import React, { createContext, useContext, useEffect, useRef, useState, useCallback } from 'react';
import { api } from '../api/client.js';
import { createAuthSession } from '../utils/authSession.js';

const TOKEN_KEY = 'pickleRickToken';

const AuthContext = createContext(null);

/**
 * Holds the logged-in user everywhere in the app (NavBar, ProfileSettings,
 * route guards). JWTs are stateless, so "logout" is entirely client-side:
 * drop the token and reset state - there is no server session to invalidate.
 *
 * PR-33: the session logic (first load, cross-tab changes, login, logout) lives
 * in utils/authSession.js, where ONE generation counter makes sure a late answer
 * for an old token can neither show the wrong user nor delete a newer token.
 */
export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  // The token THIS tab's `user` belongs to. localStorage is shared by every tab,
  // so it can change underneath us; components that must act strictly as `user`
  // (e.g. notifications, PR-33) send this token, not whatever is stored now.
  const [token, setToken] = useState(() => localStorage.getItem(TOKEN_KEY));
  const sessionRef = useRef(null);

  // Lazily (re)created: after StrictMode's mount/cleanup/mount the disposed
  // instance is replaced by a fresh one.
  const getSession = useCallback(() => {
    if (!sessionRef.current) {
      sessionRef.current = createAuthSession({
        api,
        storage: localStorage,
        key: TOKEN_KEY,
        apply: (patch) => {
          if ('user' in patch) setUser(patch.user);
          if ('token' in patch) setToken(patch.token);
          if ('loading' in patch) setLoading(patch.loading);
        },
      });
    }
    return sessionRef.current;
  }, []);

  useEffect(() => {
    const session = getSession();
    function onStorage(event) {
      // key === null means the whole storage was cleared.
      if (event.key !== null && event.key !== TOKEN_KEY) return;
      session.sync();
    }
    window.addEventListener('storage', onStorage);
    session.start();
    return () => {
      window.removeEventListener('storage', onStorage);
      session.dispose();
      sessionRef.current = null;
    };
  }, [getSession]);

  // login/logout go through the same counter, so they also cancel lookups.
  const login = useCallback((nextUser, nextToken) => getSession().login(nextUser, nextToken), [getSession]);
  const logout = useCallback(() => getSession().logout(), [getSession]);

  const logoutIf = useCallback((forToken, beforeLogout) => getSession().logoutIf(forToken, beforeLogout), [getSession]);

  // Session-aware replacement for a raw setUser: refused when `forToken` is no
  // longer this tab's session, so a late profile response for account A can
  // never be shown while account B's token is active.
  const updateUser = useCallback((forToken, nextUser) => getSession().updateUser(forToken, nextUser), [getSession]);

  return (
    <AuthContext.Provider value={{ user, token, updateUser, login, logout, logoutIf, loading }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}
