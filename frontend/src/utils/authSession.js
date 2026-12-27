// =============================================================================
// Auth session tracker (PR-33 / FR-13, NFR-03)
// =============================================================================
// Kept free of React so its ordering rules can be tested with `node --test`.
//
// localStorage is shared by every browser tab, so the stored token can change
// while a "who am I?" request (api.me) is still in flight. Every way the session
// can change - first load, a `storage` event from another tab, login, logout -
// therefore goes through ONE generation counter. A response is applied only if
// no newer session change has started since the request was sent; otherwise it
// belongs to an old session and is dropped. This covers both a late SUCCESS
// (which would show the wrong user) and a late FAILURE (which would delete the
// newer session's token).
//
// `apply(patch)` receives partial { user, token, loading } updates.

export function createAuthSession({ api, storage, key, apply }) {
  let generation = 0;
  let disposed = false;
  // The token whose user is (or is being) shown. updateUser() compares against it.
  let currentToken = storage.getItem(key);

  function emit(patch) {
    if (!disposed) apply(patch);
  }

  /** Identify whoever `token` belongs to. Supersedes any lookup in flight. */
  function identify(token) {
    const run = ++generation;
    currentToken = token;
    emit({ user: null, token, loading: true }); // never keep showing the previous account
    api
      .me(token)
      .then(({ user }) => {
        if (run === generation) emit({ user, loading: false });
      })
      .catch(() => {
        if (run !== generation) return; // a newer session owns the state now
        // Only discard the stored token if it is still the one that failed.
        if (storage.getItem(key) === token) storage.removeItem(key);
        emit({ user: null, token: null, loading: false });
      });
  }

  function logout() {
    generation++;
    currentToken = null;
    storage.removeItem(key);
    emit({ user: null, token: null, loading: false });
  }

  return {
    /** First load of this tab: resolve the stored token, if any. */
    start() {
      const stored = storage.getItem(key);
      if (!stored) {
        generation++;
        currentToken = null;
        emit({ user: null, token: null, loading: false });
        return;
      }
      identify(stored);
    },
    /** Another tab changed the stored token (login, logout or account switch). */
    sync() {
      const next = storage.getItem(key);
      if (!next) {
        generation++;
        currentToken = null;
        emit({ user: null, token: null, loading: false });
        return;
      }
      identify(next);
    },
    login(user, token) {
      generation++; // any pending lookup is now out of date
      currentToken = token;
      storage.setItem(key, token);
      emit({ user, token, loading: false });
    },
    logout,
    /**
     * Log out only if `forToken` is still the stored token, for work that ends
     * a session after a request (account deletion). If another tab has signed
     * into a different account meanwhile, leave it alone. `beforeLogout` runs
     * first, only when logging out. Returns whether it logged out.
     */
    logoutIf(forToken, beforeLogout) {
      if (!forToken || storage.getItem(key) !== forToken) return false;
      beforeLogout?.();
      logout();
      return true;
    },
    /**
     * Replace the displayed user with a fresh copy (e.g. after a profile save).
     * `forToken` is the token the request was made under. If the session has
     * changed since (another tab switched account, logout), the answer belongs
     * to an old account and is dropped. Returns whether it was applied.
     */
    updateUser(forToken, user) {
      if (disposed || !forToken || forToken !== currentToken) return false;
      emit({ user });
      return true;
    },
    /** The provider unmounted: apply nothing further. */
    dispose() {
      disposed = true;
      generation++;
    },
  };
}
