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
 * `onlyStatuses` (optional) re-checks each booking's CURRENT status inside the
 * insert itself, so a booking that changed state after the caller chose it
 * (e.g. a player cancelled it a moment ago) is skipped rather than reported
 * with the wrong cause.
 *
 * @param {{type: string, event: string, reason?: string, onlyStatuses?: string[]}} details
 * @returns {Promise<number>} how many notifications were created
 */
async function createForBookings(client, bookingIds, { type, event, reason = null, onlyStatuses = null }) {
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
            AND ($5::text[] IS NULL OR b.status = ANY($5::text[]))
         ON CONFLICT (booking_id, type) DO NOTHING`,
        [bookingIds, type, event, reason, onlyStatuses]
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
    // FOR UPDATE OF b locks the booking rows we are about to report. A player
    // cancelling one of them concurrently must wait for this transaction (and
    // then finds the booking deleted), or have committed BEFORE we look, in
    // which case Postgres re-checks the status filter below and skips it. Either
    // way nobody is told "the admin deleted their account" about a booking they
    // cancelled themselves. Lock order is court rows (taken by deleteUser) then
    // booking rows, the same as approval; cancellation only ever takes one
    // booking row, so no lock cycle is possible.
    const affected = await client.query(
        `SELECT b.id
           FROM bookings b
           JOIN courts c ON c.id = b.court_id
          WHERE c.admin_id = $1
            AND b.booked_by <> $1
            AND b.status IN ('pending', 'approved')
            AND b.booking_date + make_interval(hours => b.start_hour + 1)
                > (COALESCE($3::timestamptz, NOW()) AT TIME ZONE $2::text)
            FOR UPDATE OF b`,
        [adminId, BOOKING_TIME_ZONE, now]
    );

    return createForBookings(client, affected.rows.map((row) => row.id), {
        type: TYPE_CANCELLED,
        event: 'cancelled',
        reason: 'the court admin deleted their account, so this court is no longer available',
        // Belt and braces with the row lock above: the insert re-checks status.
        onlyStatuses: ['pending', 'approved'],
    });
}

/**
 * One page of the caller's own notifications, newest first, plus their TOTAL
 * unread count (all unread rows, not just this page) and whether older ones
 * exist. Empty result => unreadCount 0, hasMore false.
 *
 * Paging is keyset-based: `before` is the id of the last notification the
 * client already has, and the page continues strictly after it in
 * (created_at, id) order. Unlike OFFSET, notifications arriving meanwhile can
 * neither repeat nor skip rows, so every unread item is reachable (FR-13).
 * The cursor lookup is scoped to the caller, so another user's id is just an
 * unknown cursor and yields an empty page.
 */
async function listForUser(userId, { limit = DEFAULT_LIST_LIMIT, before = null } = {}) {
    const safeLimit = Math.min(Math.max(parseInt(limit, 10) || DEFAULT_LIST_LIMIT, 1), MAX_LIST_LIMIT);
    // Ask for one extra row: its presence tells us there is another page.
    // ONE statement returns both the page and the unread total. A single SQL
    // statement reads one MVCC snapshot, so a notification committed meanwhile
    // can never appear in the count but not the list (or vice versa), which
    // would show "No notifications yet" beside an unread badge. The unread CTE
    // always yields exactly one row, so LEFT JOIN keeps the count even when the
    // page is empty (those rows then have a NULL id).
    const result = await pool.query(
        `WITH page AS (
             SELECT id, type, message, is_read, created_at
               FROM notifications
              WHERE recipient_id = $1
                AND ($3::uuid IS NULL
                     OR (created_at, id) < (SELECT created_at, id FROM notifications
                                             WHERE id = $3::uuid AND recipient_id = $1))
              ORDER BY created_at DESC, id DESC
              LIMIT $2
         ), unread AS (
             SELECT COUNT(*)::int AS unread_count FROM notifications
              WHERE recipient_id = $1 AND is_read = FALSE
         )
         SELECT page.id, page.type, page.message, page.is_read, page.created_at, unread.unread_count
           FROM unread LEFT JOIN page ON TRUE
          ORDER BY page.created_at DESC, page.id DESC`,
        [userId, safeLimit + 1, before]
    );

    const unreadCount = result.rows.length > 0 ? result.rows[0].unread_count : 0;
    const items = result.rows
        .filter((row) => row.id !== null)
        .map(({ unread_count, ...notification }) => notification);
    const hasMore = items.length > safeLimit;
    return { notifications: items.slice(0, safeLimit), unreadCount, hasMore };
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
