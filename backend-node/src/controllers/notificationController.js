// =============================================================================
// Notification controller  (PR-33 / FR-13, NFR-03)
// =============================================================================
// Every handler acts only on req.user.id, which requireAuth takes from the
// verified JWT. No user id is ever read from the URL, query or body, so one
// user can never list or change another user's notifications.

const Notification = require('../models/Notification');

// A malformed id can never match a row; answer 404 instead of letting
// Postgres raise an "invalid uuid" error (which would be a 500).
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /api/notifications  (any logged-in user)
 * Own notifications, newest first, with the total unread count and `hasMore`.
 * `?limit=` (1-100) sizes the page; `?before=<notification id>` fetches the next
 * (older) page so every unread notification can be reached.
 */
async function listMyNotifications(req, res, next) {
    try {
        const { limit, before } = req.query;
        // Express turns `?before[]=x` / `?before[a]=x` into arrays/objects. Only a
        // plain string can be a cursor; anything else is rejected here so it never
        // reaches PostgreSQL (where it would surface as a 500).
        if (before !== undefined && (typeof before !== 'string' || !UUID_PATTERN.test(before))) {
            return res.status(400).json({ error: 'before must be a notification id' });
        }
        // `limit` must be ENTIRELY digits ("10abc", "1e3", "-5", arrays are all
        // malformed; parseInt would have silently accepted some of them). Values
        // above the maximum are still capped in the model, as documented.
        if (limit !== undefined && (typeof limit !== 'string' || !/^\d+$/.test(limit) || Number(limit) < 1)) {
            return res.status(400).json({ error: 'limit must be a whole number of at least 1' });
        }
        const { notifications, unreadCount, hasMore } = await Notification.listForUser(req.user.id, { limit, before });
        res.json({ notifications, unreadCount, hasMore });
    } catch (error) {
        next(error);
    }
}

/**
 * PATCH /api/notifications/:id/read
 * Idempotent: marking an already-read notification succeeds and leaves the
 * unread count unchanged. Someone else's (or a missing) id is a 404 so the
 * response never reveals whether another user's notification exists.
 */
async function markNotificationRead(req, res, next) {
    try {
        const { id } = req.params;
        if (!UUID_PATTERN.test(id)) {
            return res.status(404).json({ error: 'Notification not found' });
        }
        const notification = await Notification.markRead(id, req.user.id);
        if (!notification) {
            return res.status(404).json({ error: 'Notification not found' });
        }
        const unreadCount = await Notification.countUnread(req.user.id);
        res.json({ notification, unreadCount });
    } catch (error) {
        next(error);
    }
}

/** PATCH /api/notifications/read-all - mark every own unread notification read. */
async function markAllNotificationsRead(req, res, next) {
    try {
        const updated = await Notification.markAllRead(req.user.id);
        const unreadCount = await Notification.countUnread(req.user.id);
        res.json({ updated, unreadCount });
    } catch (error) {
        next(error);
    }
}

module.exports = { listMyNotifications, markNotificationRead, markAllNotificationsRead };
