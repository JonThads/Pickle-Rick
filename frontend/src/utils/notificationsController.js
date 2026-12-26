// =============================================================================
// Notifications controller (PR-33 / FR-13)
// =============================================================================
// The state machine behind the dashboard's notifications panel, kept free of
// React so its ordering rules can be tested with plain `node --test` (the
// frontend has no test framework and none may be added).
//
// Two rules keep the screen honest:
//
//  1. ONE CONTROLLER PER LOGIN SESSION. The panel creates a controller for a
//     given token and calls dispose() when that token goes away. A disposed
//     controller never touches state again, so a response that arrives after the
//     user switched accounts (e.g. in another tab) is discarded instead of being
//     shown under the wrong identity. Every request is also sent with the token
//     the controller was created for, never "whatever is in localStorage now".
//
//  2. NO STALE LIST OVERWRITES A NEWER FACT. `version` is bumped when a list load
//     starts and when a mark-as-read starts AND finishes. A list response (first
//     page or older page) is applied only if the version is still the one it
//     started with; otherwise it may describe the world from before the
//     mutation and is dropped. The unread count after a mutation always comes
//     from the server's reply to that mutation.

export function createNotificationsController(api, token) {
  let disposed = false;
  let version = 0;
  let loadsInFlight = 0; // first-page loads not answered yet (see loadMore)
  const listeners = new Set();

  let state = {
    status: 'loading', // 'loading' | 'error' | 'ready'
    errorMessage: '',
    refreshError: '', // a refresh failed while an older list is still shown
    notifications: [],
    unreadCount: 0,
    hasMore: false,
    loadingMore: false,
    refreshing: false, // a first-page load is in flight; older pages must wait
    moreError: '',
    markingId: null, // a notification id, 'all', or null
    actionError: '',
  };

  function set(patch) {
    if (disposed) return;
    state = { ...state, ...patch };
    listeners.forEach((fn) => fn(state));
  }

  /** Loads the FIRST (newest) page, replacing whatever was shown. */
  async function load() {
    const started = ++version;
    loadsInFlight++;
    // Keep showing the previous list while refreshing; only the very first load
    // (or a retry after an error) shows the loading state.
    set(state.status !== 'ready' ? { status: 'loading', refreshing: true } : { refreshing: true });
    try {
      const data = await api.listNotifications(undefined, token);
      if (disposed || started !== version) return;
      set({
        notifications: data.notifications,
        unreadCount: data.unreadCount,
        hasMore: Boolean(data.hasMore),
        moreError: '',
        errorMessage: '',
        refreshError: '',
        status: 'ready',
      });
    } catch (err) {
      if (disposed || started !== version) return;
      // A failed refresh keeps the list already on screen (it is still the last
      // thing we know) but must SAY it could not be refreshed, otherwise an old
      // "No notifications yet" would pass for current fact. The panel shows a
      // warning with a retry button while refreshError is set.
      if (state.status === 'ready') {
        set({ refreshError: err.message });
        return;
      }
      set({ errorMessage: err.message, status: 'error' });
    } finally {
      loadsInFlight--;
      set({ refreshing: loadsInFlight > 0 });
    }
  }

  /** Appends the next older page, continuing after the last notification shown. */
  async function loadMore() {
    const last = state.notifications[state.notifications.length - 1];
    // A first-page refresh in flight will replace the list, so an older-page
    // request made now would continue after a cursor that may no longer belong
    // to the list on screen and could skip items (an unread one included).
    // The panel disables the button meanwhile; this guard covers any caller.
    if (!last || state.loadingMore || loadsInFlight > 0) return;
    const started = version;
    set({ loadingMore: true, moreError: '' });
    try {
      const data = await api.listNotifications(last.id, token);
      if (disposed) return;
      const current = state.notifications[state.notifications.length - 1];
      if (started !== version || !current || current.id !== last.id) {
        // Superseded, or the list no longer ends at our cursor: drop the page
        // and allow a retry.
        set({ loadingMore: false });
        return;
      }
      const seen = new Set(state.notifications.map((n) => n.id));
      set({
        notifications: [...state.notifications, ...data.notifications.filter((n) => !seen.has(n.id))],
        unreadCount: data.unreadCount,
        hasMore: Boolean(data.hasMore),
        loadingMore: false,
      });
    } catch (err) {
      if (disposed) return;
      set({ moreError: err.message, loadingMore: false });
    }
  }

  // Shared by markRead / markAllRead.
  async function mutate(markingId, call, applyToList, reloadAfter = false) {
    if (state.markingId !== null) return; // one mutation at a time (buttons are disabled too)
    // A list load in flight now is about to be discarded, and may be the only
    // one carrying a newly arrived notification: it has to be asked for again.
    const interrupted = loadsInFlight > 0;
    ++version; // any list request already in flight is now stale
    set({ markingId, actionError: '' });
    try {
      const data = await call();
      if (disposed) return;
      const reload = reloadAfter || interrupted || loadsInFlight > 0;
      ++version; // ...and so is one that started while we were waiting
      set({
        notifications: state.notifications.map(applyToList),
        unreadCount: data.unreadCount,
        markingId: null,
      });
      // Mark-all can only vouch for what the server had when it ran. Anything
      // that arrived since may be on screen as unread (or not yet), so take the
      // authoritative list instead of trusting the local edit. load() reports
      // its own failure through refreshError, so it is not awaited here.
      if (reload) load();
    } catch (err) {
      if (disposed) return;
      set({ actionError: err.message, markingId: null });
      // The mutation failed, but it still discarded any load that overlapped it.
      if (interrupted || loadsInFlight > 0) load();
    }
  }

  const markRead = (notification) =>
    mutate(
      notification.id,
      () => api.markNotificationRead(notification.id, token),
      (n) => (n.id === notification.id ? { ...n, is_read: true } : n)
    );

  // The server marks every unread row, including pages not loaded yet.
  // Only items already shown when the request STARTED were certainly covered by
  // the server's update; a notification that arrives while it is in flight stays
  // unread on screen (the server's reply count and the reload then settle it).
  const markAllRead = () => {
    const coveredIds = new Set(state.notifications.map((n) => n.id));
    return mutate(
      'all',
      () => api.markAllNotificationsRead(token),
      (n) => (coveredIds.has(n.id) ? { ...n, is_read: true } : n),
      true
    );
  };

  return {
    getState: () => state,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    load,
    loadMore,
    markRead,
    markAllRead,
    /** Called when the session ends; every later response is ignored. */
    dispose() {
      disposed = true;
      listeners.clear();
    },
  };
}
