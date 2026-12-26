// =============================================================================
// Notification model  (PR-33 / FR-13, UC-05-03, UC-06)
// =============================================================================
// In-app notifications only. The write helpers here take the caller's
// transaction `client` (never the pool) on purpose: a notification must commit
// or roll back together with the booking change it describes, so it has to run
// on the same connection.

const pool = require('../config/db');

// The wall-clock zone in which booking_date / start_hour are expressed. A
// booking's "scheduled end" is compared with the current time in this zone
// (bookings are stored as a plain date + hour, with no zone of their own).
const BOOKING_TIME_ZONE = process.env.BOOKING_TIME_ZONE || 'Asia/Manila';

const TYPE_APPROVED = 'booking_approved';
const TYPE_CANCELLED = 'booking_cancelled';

const MAX_LIST_LIMIT = 100;
const DEFAULT_LIST_LIMIT = 50;

/**
 * Create one notification per booking id, on the caller's transaction.
 *
 * The message is built in SQL from the live booking + court rows so that it is
 * a frozen snapshot: it states the event, court name, date, time slot and the
 * reason (when given), and keeps reading correctly after the booking and court
 * are deleted. Dates/hours are formatted in SQL to avoid any Node time-zone
 * shift of a DATE column.
 *
 * Idempotent: the unique (booking_id, type) index plus ON CONFLICT DO NOTHING
 * means a repeated or concurrent attempt for the same change adds nothing.
 * Any other error is thrown, so the caller's transaction rolls back (FR-13).
 *
 * @param {object} client - checked-out pg client inside BEGIN..COMMIT
 * @param {string[]} bookingIds - bookings whose owners are to be notified
 * @param {{type: string, event: string, reason?: string}} details
 * @returns {Promise<number>} how many notifications were created
 */
async function createForBookings(client, bookingIds, { type, event, reason = null }) {
    if (!bookingIds || bookingIds.length === 0) return 0;

    const result = await client.query(
        `INSERT INTO notifications (recipient_id, booking_id, type, message)
         SELECT b.booked_by, b.id, $2::text,
                'Your booking at ' || c.name
                || ' on ' || to_char(b.booking_date, 'YYYY-MM-DD')
                || ', ' || to_char(b.booking_date + make_interval(hours => b.start_hour), 'FMHH12:MI AM')
                || ' - ' || to_char(b.booking_date + make_interval(hours => b.start_hour + 1), 'FMHH12:MI AM')
                || ' was ' || $3::text || '.'
                || CASE WHEN $4::text IS NULL THEN '' ELSE ' Reason: ' || $4::text || '.' END
           FROM bookings b
           JOIN courts c ON c.id = b.court_id
          WHERE b.id = ANY($1::uuid[])
         ON CONFLICT (booking_id, type) DO NOTHING`,
        [bookingIds, type, event, reason]
    );

    return result.rowCount;
}

/**
 * UC-06 / FR-13: before an admin's courts are deleted, notify the owner of
 * every pending or approved booking on them whose scheduled end is still in
 * the future. Finished and already-cancelled bookings are excluded, and so is
 * a booking ending exactly at `now` (strictly later only). The admin's own
 * bookings are skipped: they are being deleted with the account.
 *
 * `now` exists so tests can pin the clock; production passes nothing (NOW()).
 *
 * @returns {Promise<number>} how many players were notified
 */
async function notifyOwnersOfDeletedAdminCourts(client, adminId, { now = null } = {}) {
    const affected = await client.query(
        `SELECT b.id
           FROM bookings b
           JOIN courts c ON c.id = b.court_id
          WHERE c.admin_id = $1
            AND b.booked_by <> $1
            AND b.status IN ('pending', 'approved')
            AND b.booking_date + make_interval(hours => b.start_hour + 1)
                > (COALESCE($3::timestamptz, NOW()) AT TIME ZONE $2::text)`,
        [adminId, BOOKING_TIME_ZONE, now]
    );

    return createForBookings(client, affected.rows.map((row) => row.id), {
        type: TYPE_CANCELLED,
        event: 'cancelled',
        reason: 'the court admin deleted their account, so this court is no longer available',
    });
}

/**
 * The caller's own notifications, newest first, plus their total unread count
 * in the same statement (one consistent snapshot). The count covers ALL unread
 * rows, not just the page returned. Empty result => unreadCount 0.
 */
async function listForUser(userId, limit = DEFAULT_LIST_LIMIT) {
    const safeLimit = Math.min(Math.max(parseInt(limit, 10) || DEFAULT_LIST_LIMIT, 1), MAX_LIST_LIMIT);
    const result = await pool.query(
        `SELECT id, type, message, is_read, created_at,
                (COUNT(*) FILTER (WHERE NOT is_read) OVER ())::int AS unread_count
           FROM notifications
          WHERE recipient_id = $1
          ORDER BY created_at DESC, id DESC
          LIMIT $2`,
        [userId, safeLimit]
    );

    const unreadCount = result.rows.length ? result.rows[0].unread_count : 0;
    const notifications = result.rows.map(({ unread_count, ...rest }) => rest);
    return { notifications, unreadCount };
}

async function countUnread(userId) {
    const result = await pool.query(
        `SELECT COUNT(*)::int AS count FROM notifications
          WHERE recipient_id = $1 AND is_read = FALSE`,
        [userId]
    );
    return result.rows[0].count;
}

/**
 * Mark one notification read. The recipient_id condition IS the ownership
 * check: someone else's notification matches no row, exactly like a missing
 * one, so nothing about other users' data is revealed. Re-marking an already
 * read notification still matches and succeeds (idempotent).
 */
async function markRead(notificationId, userId) {
    const result = await pool.query(
        `UPDATE notifications SET is_read = TRUE
          WHERE id = $1 AND recipient_id = $2
          RETURNING id, type, message, is_read, created_at`,
        [notificationId, userId]
    );
    return result.rows[0] || null;
}

/** Mark all of the caller's unread notifications read; returns how many changed. */
async function markAllRead(userId) {
    const result = await pool.query(
        `UPDATE notifications SET is_read = TRUE
          WHERE recipient_id = $1 AND is_read = FALSE`,
        [userId]
    );
    return result.rowCount;
}

module.exports = {
    TYPE_APPROVED,
    TYPE_CANCELLED,
    BOOKING_TIME_ZONE,
    createForBookings,
    notifyOwnersOfDeletedAdminCourts,
    listForUser,
    countUnread,
    markRead,
    markAllRead,
};
