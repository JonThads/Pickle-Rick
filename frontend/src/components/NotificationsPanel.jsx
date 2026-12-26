import React, { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { useAuth } from '../context/AuthContext.jsx';
import { createNotificationsController } from '../utils/notificationsController.js';

const INITIAL_STATE = {
  status: 'loading', errorMessage: '', notifications: [], unreadCount: 0, hasMore: false,
  loadingMore: false, refreshing: false, moreError: '', markingId: null, actionError: '', refreshError: '',
};

/**
 * PR-33 / FR-13: the Player dashboard's in-app notifications.
 *
 * - Loads on mount (so the unread badge is right as soon as the dashboard
 *   opens) and again every time the list is opened.
 * - The badge never lies: while the first load is running it shows "…", if
 *   the load failed it shows "!" instead of a misleading 0.
 * - Marking a notification read re-fetches, so the count always comes from the
 *   server rather than a local guess.
 */
export default function NotificationsPanel() {
  // The token this tab's user logged in with. A new token (another tab switched
  // account) means a new session: the old controller is disposed and everything
  // on screen is replaced, so account A's notifications never show under B.
  const { token } = useAuth();
  const [open, setOpen] = useState(false);
  const [controller, setController] = useState(null);
  const [state, setState] = useState(INITIAL_STATE);

  // Created inside the effect (not useMemo) so React StrictMode's
  // mount/cleanup/mount cycle gets a fresh, un-disposed controller.
  useEffect(() => {
    setOpen(false); // collapse the list when the session changes
    setState(INITIAL_STATE);
    if (!token) {
      setController(null);
      return undefined;
    }
    const next = createNotificationsController(api, token);
    const unsubscribe = next.subscribe(setState);
    setController(next);
    next.load(); // load with the dashboard
    return () => {
      unsubscribe();
      next.dispose(); // late responses for this session are dropped
    };
  }, [token]);

  const {
    status, errorMessage, notifications, unreadCount, hasMore,
    loadingMore, refreshing, moreError, markingId, actionError, refreshError,
  } = state;
  const load = () => controller?.load();
  const loadMore = () => controller?.loadMore();
  const markRead = (n) => controller?.markRead(n);
  const markAllRead = () => controller?.markAllRead();

  function toggle() {
    const next = !open;
    setOpen(next);
    if (next) load(); // reload every time the list is opened
  }

  let badge = String(unreadCount);
  if (status === 'loading') badge = '…';
  if (status === 'error' || refreshError) badge = '!';
  const showBadge = status !== 'ready' || unreadCount > 0 || Boolean(refreshError);
  const badgeIsWarning = status === 'error' || Boolean(refreshError);

  return (
    <section aria-label="Notifications" style={{ marginBottom: '1.5rem' }}>
      <button
        type="button"
        className="secondary"
        onClick={toggle}
        aria-expanded={open}
        aria-controls="notification-list"
      >
        Notifications
        {showBadge && (
          <span
            className={`stamp ${badgeIsWarning ? 'stamp-hazard' : 'stamp-wax'}`}
            style={{ marginLeft: '0.5rem' }}
            aria-label={
              status === 'loading' ? 'Loading notifications'
                : status === 'error' ? 'Notifications failed to load'
                  : refreshError ? 'Notifications could not be refreshed and may be out of date'
                    : `${unreadCount} unread notifications`
            }
          >
            {badge}
          </span>
        )}
      </button>

      {open && (
        <div id="notification-list" className="card" style={{ marginTop: '0.5rem', padding: '1rem' }}>
          {status === 'loading' && <p style={{ color: 'var(--color-ink-muted)' }}>Loading notifications…</p>}

          {status === 'error' && (
            <div role="alert">
              <p>Couldn&apos;t load notifications: {errorMessage}</p>
              <button type="button" className="secondary" onClick={load}>Try again</button>
            </div>
          )}

          {/* A refresh failed but an older list is shown: say so, offer a retry. */}
          {status === 'ready' && refreshError && (
            <div role="alert">
              <p>Couldn&apos;t refresh notifications ({refreshError}). What&apos;s shown may be out of date.</p>
              <button type="button" className="secondary" onClick={load}>Try again</button>
            </div>
          )}

          {status === 'ready' && notifications.length === 0 && !refreshError && (
            <p style={{ color: 'var(--color-ink-muted)' }}>No notifications yet.</p>
          )}

          {status === 'ready' && notifications.length > 0 && (
            <>
              {actionError && <p role="alert" style={{ color: 'var(--color-hazard)' }}>{actionError}</p>}
              {unreadCount > 0 && (
                <button type="button" className="secondary" disabled={markingId !== null} onClick={markAllRead}>
                  Mark all as read
                </button>
              )}
              <ul style={{ listStyle: 'none', margin: '0.75rem 0 0', padding: 0, display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                {notifications.map((n) => (
                  <li
                    key={n.id}
                    style={{
                      display: 'flex', alignItems: 'center', gap: '0.75rem',
                      borderLeft: `4px solid ${n.is_read ? 'var(--color-border)' : 'var(--color-court-green)'}`,
                      paddingLeft: '0.75rem',
                    }}
                  >
                    <div style={{ flex: 1 }}>
                      <p style={{ margin: 0, fontWeight: n.is_read ? 'normal' : 'bold' }}>{n.message}</p>
                      <span className="label-tag">{new Date(n.created_at).toLocaleString()}</span>
                    </div>
                    {!n.is_read && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={markingId !== null}
                        onClick={() => markRead(n)}
                      >
                        {markingId === n.id ? 'Marking…' : 'Mark as read'}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
              {moreError && <p role="alert" style={{ color: 'var(--color-hazard)' }}>Couldn&apos;t load older notifications: {moreError}</p>}
              {hasMore && (
                <button
                  type="button"
                  className="secondary"
                  style={{ marginTop: '0.75rem' }}
                  disabled={loadingMore || refreshing}
                  onClick={loadMore}
                >
                  {loadingMore ? 'Loading…' : moreError ? 'Try again' : 'Load older notifications'}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
