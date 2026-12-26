import React, { createContext, useContext, useEffect, useRef, useState, useCallback } from 'react';
import { api } from '../api/client.js';

const TOKEN_KEY = 'pickleRickToken';

const AuthContext = createContext(null);

/**
 * Holds the logged-in user everywhere in the app (NavBar, ProfileSettings,
 * route guards). JWTs are stateless, so "logout" is entirely client-side:
 * drop the token and reset state - there is no server session to invalidate.
 */
export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  // The token THIS tab's `user` belongs to. localStorage is shared by every tab,
  // so it can change underneath us; components that must act strictly as `user`
  // (e.g. notifications, PR-33) send this token, not whatever is stored now.
  const [token, setToken] = useState(() => localStorage.getItem(TOKEN_KEY));

  useEffect(() => {
    const stored = localStorage.getItem(TOKEN_KEY);
    if (!stored) {
      setLoading(false);
      return;
    }
    api
      .me(stored)
      .then(({ user: me }) => setUser(me))
      .catch(() => {
        localStorage.removeItem(TOKEN_KEY);
        setToken(null);
      })
      .finally(() => setLoading(false));
  }, []);

  // PR-33: another tab logged in, out, or switched account. Drop the user at
  // once (so nothing keeps showing the previous account) and re-identify from
  // the new token. A counter ignores an answer for a token that was itself
  // replaced while we waited.
  const syncRun = useRef(0);
  useEffect(() => {
    function onStorage(event) {
      // key === null means the whole storage was cleared.
      if (event.key !== null && event.key !== TOKEN_KEY) return;
      const run = ++syncRun.current;
      const next = localStorage.getItem(TOKEN_KEY);
      setUser(null);
      setToken(next);
      if (!next) {
        setLoading(false);
        return;
      }
      setLoading(true);
      api
        .me(next)
        .then(({ user: me }) => {
          if (run === syncRun.current) setUser(me);
        })
        .catch(() => {
          if (run === syncRun.current) {
            localStorage.removeItem(TOKEN_KEY);
            setToken(null);
          }
        })
        .finally(() => {
          if (run === syncRun.current) setLoading(false);
        });
    }
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const login = useCallback((nextUser, nextToken) => {
    syncRun.current++; // a pending cross-tab lookup is now out of date
    localStorage.setItem(TOKEN_KEY, nextToken);
    setToken(nextToken);
    setUser(nextUser);
  }, []);

  const logout = useCallback(() => {
    syncRun.current++;
    localStorage.removeItem(TOKEN_KEY);
    setToken(null);
    setUser(null);
  }, []);

  return (
    <AuthContext.Provider value={{ user, token, setUser, login, logout, loading }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}
