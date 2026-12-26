import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client.js';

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
  const [open, setOpen] = useState(false);
  const [notifications, setNotifications] = useState([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [status, setStatus] = useState('loading'); // 'loading' | 'error' | 'ready'
  const [errorMessage, setErrorMessage] = useState('');
  const [markingId, setMarkingId] = useState(null);
  const [actionError, setActionError] = useState('');
  // The server returns newest-first pages; hasMore says older ones exist, so a
  // player with more than one page can still reach every unread notification.
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState('');
  // Ignore responses from a request that has since been superseded.
  const latestRequest = useRef(0);

  // Loads the FIRST (newest) page, replacing whatever was shown.
  const load = useCallback(async () => {
    const requestId = ++latestRequest.current;
    setStatus((current) => (current === 'ready' ? current : 'loading'));
    try {
      const data = await api.listNotifications();
      if (requestId !== latestRequest.current) return;
      setNotifications(data.notifications);
      setUnreadCount(data.unreadCount);
      setHasMore(Boolean(data.hasMore));
      setMoreError('');
      setErrorMessage('');
      setStatus('ready');
    } catch (err) {
      if (requestId !== latestRequest.current) return;
      setErrorMessage(err.message);
      setStatus('error');
    }
  }, []);

  // Appends the next older page, continuing after the last notification shown.
  async function loadMore() {
    const last = notifications[notifications.length - 1];
    if (!last || loadingMore) return;
    const requestId = latestRequest.current; // a reload in between makes this stale
    setLoadingMore(true);
    setMoreError('');
    try {
      const data = await api.listNotifications(last.id);
      if (requestId !== latestRequest.current) return;
      setNotifications((current) => {
        const seen = new Set(current.map((n) => n.id));
        return [...current, ...data.notifications.filter((n) => !seen.has(n.id))];
      });
      setUnreadCount(data.unreadCount);
      setHasMore(Boolean(data.hasMore));
    } catch (err) {
      setMoreError(err.message);
    } finally {
      setLoadingMore(false);
    }
  }

  useEffect(() => {
    load();
  }, [load]);

  function toggle() {
    const next = !open;
    setOpen(next);
    if (next) load(); // reload every time the list is opened
  }

  async function markRead(notification) {
    setMarkingId(notification.id);
    setActionError('');
    try {
      const data = await api.markNotificationRead(notification.id);
      // Update in place (a reload would drop the older pages already loaded) and
      // take the unread count from the server's answer, not a local guess.
      setNotifications((current) => current.map((n) => (n.id === notification.id ? { ...n, is_read: true } : n)));
      setUnreadCount(data.unreadCount);
    } catch (err) {
      setActionError(err.message);
    } finally {
      setMarkingId(null);
    }
  }

  async function markAllRead() {
    setMarkingId('all');
    setActionError('');
    try {
      const data = await api.markAllNotificationsRead();
      // The server marks every unread row, including pages not loaded yet.
      setNotifications((current) => current.map((n) => ({ ...n, is_read: true })));
      setUnreadCount(data.unreadCount);
    } catch (err) {
      setActionError(err.message);
    } finally {
      setMarkingId(null);
    }
  }

  let badge = String(unreadCount);
  if (status === 'loading') badge = '…';
  if (status === 'error') badge = '!';
  const showBadge = status !== 'ready' || unreadCount > 0;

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
            className={`stamp ${status === 'error' ? 'stamp-hazard' : 'stamp-wax'}`}
            style={{ marginLeft: '0.5rem' }}
            aria-label={
              status === 'loading' ? 'Loading notifications'
                : status === 'error' ? 'Notifications failed to load'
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

          {status === 'ready' && notifications.length === 0 && (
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
                  disabled={loadingMore}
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
