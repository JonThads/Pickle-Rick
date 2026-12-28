// =============================================================================
// Booking model
// =============================================================================
// This file covers both the `bookings` table and the `booking_players` table
// (the "Pasalo" join-request feature from the Business Rules doc).

const pool = require('../config/db');
const Notification = require('./Notification');

// PR-138: same zone notifications use to judge "has this booking started/ended".
const { BOOKING_TIME_ZONE } = Notification;

const MAX_PLAYERS_PER_BOOKING = 8; // FR-08 / Pasalo Rules: includes the booking owner.

/**
 * Create a booking for one hour slot on one court/date (BR-03, FR-06).
 * PR-13 / FR-06 / NFR-01: lock the parent court before checking the slot.
 * The same lock is used during approval (PR-15), so a pending insert cannot
 * slip in after an approval has cancelled its competitors. A court lock is
 * deliberately simple: it also works when the slot has no booking row yet.
 * It serializes writes per court, which is acceptable for this local app.
 * The partial unique index is a final guard for APPROVED rows only.
 * PR-17 / NFR-02: different players' PENDING requests currently coexist;
 * this describes implementation, not an agreed booking policy. Business
 * Rules forbid competing initial requests, but UC-05-03 (Admin) assumes
 * them. The project owner's decision remains open; FR-08 Pasalo joins are separate.
 */

async function createBooking({ courtId, bookedBy, bookingDate, startHour, status }) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query('SELECT id FROM courts WHERE id = $1 FOR UPDATE', [courtId]);
        // SQL repeats the controller guard under the lock: the earlier read
        // alone cannot protect against a simultaneous create or approval.
        const result = await client.query(
            `INSERT INTO bookings (court_id, booked_by, booking_date, start_hour, status)
             SELECT $1, $2, $3, $4, $5
             WHERE NOT EXISTS (
                 SELECT 1 FROM bookings
                 WHERE court_id = $1 AND booking_date = $3 AND start_hour = $4
                   AND (status = 'approved' OR (booked_by = $2 AND status = 'pending'))
             )
             RETURNING *`,
            [courtId, bookedBy, bookingDate, startHour, status]
        );
        await client.query('COMMIT');
        return result.rows[0] || null;
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}

/**
 * All bookings for one court on one day - this is what the Admin dashboard
 * shows in UC-05-03 ("Admin sees all hour time slots").
 */

async function findBookingsForCourtOnDate(courtId, bookingDate) {
    const result = await pool.query(
        `SELECT * FROM bookings
         WHERE court_id = $1 AND booking_date = $2
         ORDER BY start_hour ASC`,
        [courtId, bookingDate]
    );

    return result.rows;
}

/**
 * A single player's own bookings, across every court - this powers the
 * "My Bookings" page from BR-06.
 */

async function findBookingsForPlayer(playerId) {
    const result = await pool.query(
        `SELECT b.*, c.name AS court_name, c.location AS court_location
         FROM bookings b
         JOIN courts c ON c.id = b.court_id
         WHERE b.booked_by = $1
         ORDER BY b.booking_date DESC, b.start_hour ASC`,
        [playerId]
    );

    return result.rows;
}

/**
 * Look a booking up by id - used by the controller to check ownership /
 * existence before approving, cancelling, or accepting a join request.
 */

async function findBookingById(bookingId) {
    const result = await pool.query(
        `SELECT *
         FROM bookings
         WHERE id = $1`,
        [bookingId]
    );

    return result.rows[0] || null;
}

async function updateBookingStatus(bookingId, status) {
    const result = await pool.query(
        `UPDATE bookings
         SET status = $1
         WHERE id = $2
         RETURNING *`,
        [status, bookingId]
    );

    return result.rows[0] || null;
}

/**
 * UC-05-03 (Admin), current behavior: once the admin approves a request for a
 * contested slot, every other still-PENDING request for that same
 * court/date/hour is cancelled. Only touches 'pending' rows, so it never
 * clobbers a booking that's already 'approved' or 'cancelled'. This cleanup
 * does not resolve the competing-pending-request policy noted above (PR-17).
 */

async function cancelOtherPendingBookingsForSlot(client, bookingId, courtId, bookingDate, startHour) {
    const result = await client.query(
        `UPDATE bookings
         SET status = 'cancelled'
         WHERE court_id = $1 AND booking_date = $2 AND start_hour = $3
           AND id != $4 AND status = 'pending'
         RETURNING *`,
        [courtId, bookingDate, startHour, bookingId]
    );

    return result.rows;
}

/**
 * PR-15 / UC-05-03 (Admin) / NFR-01: approval and competitor cancellation
 * are one outcome. Every statement uses the same checked-out connection;
 * an error between updates must undo the approval too. The court lock
 * matches createBooking's lock order and prevents late pending inserts.
 */
async function approveBookingAndCancelOthers(bookingId, courtId) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query('SELECT id FROM courts WHERE id = $1 FOR UPDATE', [courtId]);
        // PR-33 / FR-13: only a PENDING booking can be approved. Without this
        // guard a repeated approval would "succeed" again and notify twice.
        // Under the court lock a concurrent duplicate sees the committed
        // status, matches no row, and returns null (no state change, no notice).
        const result = await client.query(
            `UPDATE bookings SET status = 'approved'
             WHERE id = $1 AND court_id = $2 AND status = 'pending' RETURNING *`,
            [bookingId, courtId]
        );
        const approved = result.rows[0];
        if (approved) {
            const cancelled = await cancelOtherPendingBookingsForSlot(
                client, approved.id, approved.court_id, approved.booking_date, approved.start_hour
            );
            // PR-33 / FR-13 / UC-05-03: one notification for the approved
            // player and one per cancelled competitor, on this same
            // transaction. If any insert fails the catch below rolls back the
            // approval and the cancellations too.
            await Notification.createForBookings(client, [approved.id], {
                type: Notification.TYPE_APPROVED,
                event: 'approved',
            });
            await Notification.createForBookings(client, cancelled.map((row) => row.id), {
                type: Notification.TYPE_CANCELLED,
                event: 'cancelled',
                reason: "the court admin approved another player's booking for this slot",
            });
        }
        await client.query('COMMIT');
        return approved || null;
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}

/**
 * Cancel one booking; when `notifyOwner` is true (an admin cancelling someone
 * else's booking) the owner's notification is written in the same transaction
 * (PR-33 / FR-13). A player cancelling their own booking passes false.
 *
 * Only a not-yet-cancelled booking changes state, so a repeated or concurrent
 * cancel is a harmless no-op that creates no second notification: it returns
 * the current row unchanged. Returns null if the booking no longer exists.
 */
async function cancelBooking(bookingId, { notifyOwner = false } = {}) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query(
            `UPDATE bookings SET status = 'cancelled'
             WHERE id = $1 AND status <> 'cancelled' RETURNING *`,
            [bookingId]
        );
        let booking = result.rows[0];
        if (booking) {
            if (notifyOwner) {
                await Notification.createForBookings(client, [booking.id], {
                    type: Notification.TYPE_CANCELLED,
                    event: 'cancelled',
                    reason: 'cancelled by the court admin',
                });
            }
        } else {
            const existing = await client.query('SELECT * FROM bookings WHERE id = $1', [bookingId]);
            booking = existing.rows[0] || null;
        }
        await client.query('COMMIT');
        return booking;
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}

/**
 * Same as findBookingsForCourtOnDate, but joined to the owner's profile -
 * this is what the Admin court-detail accordion (UC-05-03) needs to show
 * who requested/holds each slot.
 */

async function findBookingsForCourtOnDateDetailed(courtId, bookingDate) {
    const result = await pool.query(
        `SELECT b.*, u.full_name AS owner_name, u.photo_url AS owner_photo_url
         FROM bookings b
         JOIN users u ON u.id = b.booked_by
         WHERE b.court_id = $1 AND b.booking_date = $2
         ORDER BY b.start_hour ASC`,
        [courtId, bookingDate]
    );

    return result.rows;
}

/**
 * The approved "Pasalo" participants for one booking (the owner is NOT
 * included here - they're already on the booking row itself).
 */

async function findApprovedPlayersForBooking(bookingId) {
    const result = await pool.query(
        `SELECT bp.id AS join_request_id, u.id AS player_id, u.full_name, u.photo_url
         FROM booking_players bp
         JOIN users u ON u.id = bp.player_id
         WHERE bp.booking_id = $1 AND bp.status = 'approved'
         ORDER BY bp.requested_at ASC`,
        [bookingId]
    );

    return result.rows;
}

/**
 * Pending "Pasalo" join requests on bookings owned by this player - what
 * the Player dashboard's "Incoming requests" section approves/rejects.
 */

async function findPendingJoinRequestsForOwner(ownerId) {
    const result = await pool.query(
        // Explicit columns (ARG-06): withdrawn_at is the requester's own record
        // and is not disclosed to the booking owner.
        `SELECT bp.id, bp.booking_id, bp.player_id, bp.status, bp.requested_at,
                u.full_name AS requester_name, u.photo_url AS requester_photo_url,
                b.court_id, b.booking_date, b.start_hour, c.name AS court_name
         FROM booking_players bp
         JOIN bookings b ON b.id = bp.booking_id
         JOIN users u ON u.id = bp.player_id
         JOIN courts c ON c.id = b.court_id
         WHERE b.booked_by = $1 AND bp.status = 'pending'
         ORDER BY b.booking_date ASC, b.start_hour ASC`,
        [ownerId]
    );

    return result.rows;
}

/**
 * Join requests this player has SENT (to other players' bookings), with
 * their current status - the Player dashboard's "Outgoing requests" section.
 */

async function findJoinRequestsByPlayer(playerId) {
    const result = await pool.query(
        // PR-138: the server is the authority on when a booking starts and on
        // whether backing out is still on offer (ARG-02/03): booking_status,
        // starts_at (the scheduled start as an absolute instant, read in
        // BOOKING_TIME_ZONE) and can_withdraw (pending/approved request on an
        // approved booking that has not started). The dashboard uses them
        // instead of re-deriving the time zone.
        `SELECT bp.*, b.court_id, b.booking_date, b.start_hour, c.name AS court_name,
                b.status AS booking_status,
                ((b.booking_date + make_interval(hours => b.start_hour)) AT TIME ZONE $2::text) AS starts_at,
                (bp.status IN ('pending', 'approved')
                 AND b.status = 'approved'
                 AND b.booked_by <> bp.player_id
                 AND (b.booking_date + make_interval(hours => b.start_hour))
                     > (clock_timestamp() AT TIME ZONE $2::text)) AS can_withdraw
         FROM booking_players bp
         JOIN bookings b ON b.id = bp.booking_id
         JOIN courts c ON c.id = b.court_id
         WHERE bp.player_id = $1
         ORDER BY b.booking_date DESC, b.start_hour ASC`,
        [playerId, BOOKING_TIME_ZONE]
    );

    return result.rows;
}

// -----------------------------------------------------------------------------
// "Pasalo" join requests
// -----------------------------------------------------------------------------

/**
 * How many players currently hold an "approved" seat in this booking -
 * used to enforce the 8-player cap before approving a new join request.
 */

async function countApprovedPlayers(bookingId, connection = pool) {
    const result = await connection.query(
        `SELECT COUNT(*):: int AS count
         FROM booking_players
         WHERE booking_id = $1 AND status = 'approved'`,
        [bookingId]
    );

    return result.rows[0].count;
}

/**
 * This player's own join requests (any status) among the given bookings.
 * Lets the availability endpoint show "Requested"/"Declined" instead of
 * "Join (Pasalo)" - booking_players is UNIQUE(booking_id, player_id), so a
 * second request (even after a rejection) can never succeed. (PR-118)
 */

async function findJoinRequestsByPlayerForBookings(playerId, bookingIds) {
    if (bookingIds.length === 0) return [];
    const result = await pool.query(
        `SELECT booking_id, status
         FROM booking_players
         WHERE player_id = $1 AND booking_id = ANY($2::uuid[])`,
        [playerId, bookingIds]
    );

    return result.rows;
}

async function requestToJoinBooking(bookingId, playerId) {
    const result = await pool.query(
        `INSERT INTO booking_players (booking_id, player_id, status)
         VALUES ($1, $2, 'pending')
         RETURNING *`,
        [bookingId, playerId]
    );

    return result.rows[0];
}

/**
 * PR-123 / FR-08 / NFR-01: serialize decisions on the parent booking, since
 * different join requests share its capacity. A request-row lock alone would
 * let two different players claim the last seat. Read the request AFTER the
 * booking lock is acquired so a waiting responder sees the committed decision.
 * The controller callback owns authorization/business rules; SQL and transaction
 * lifetime stay here. Never send an HTTP response until COMMIT has succeeded.
 */
async function withLockedJoinRequest(bookingPlayerId, decide) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query(
            `SELECT b.* FROM bookings b
             JOIN booking_players bp ON bp.booking_id = b.id
             WHERE bp.id = $1 FOR UPDATE OF b`,
            [bookingPlayerId]
        );
        const booking = result.rows[0] || null;
        const request = await client.query(
            'SELECT * FROM booking_players WHERE id = $1 FOR UPDATE', [bookingPlayerId]
        );
        const outcome = await decide({ client, booking, joinRequest: request.rows[0] || null });
        await client.query('COMMIT');
        return outcome;
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}

// Only called inside withLockedJoinRequest. Requiring the transaction client
// prevents accidentally performing the write on a different pool connection.
async function respondToJoinRequest(bookingPlayerId, approve, client) {
  const result = await client.query(
    `UPDATE booking_players
     SET status = $1
     WHERE id = $2 AND status = 'pending'
     RETURNING id, booking_id, player_id, status, requested_at`,
    [approve ? 'approved' : 'disapproved', bookingPlayerId]
  );

  return result.rows[0] || null;
}

/**
 * PR-138: has this booking NOT started yet? True only strictly before the
 * scheduled start (booking_date + start_hour) read as wall-clock time in
 * BOOKING_TIME_ZONE, the same zone notifications use. clock_timestamp() is
 * used instead of NOW() because NOW() is frozen at transaction start, which
 * would be stale after waiting for a lock. `now` lets tests pin the clock.
 */
async function isBeforeStart(client, bookingId, now = null) {
    // No client given (read-only callers such as availability): use the pool.
    const result = await (client || pool).query(
        `SELECT (b.booking_date + make_interval(hours => b.start_hour))
                > (COALESCE($3::timestamptz, clock_timestamp()) AT TIME ZONE $2::text) AS before_start
         FROM bookings b WHERE b.id = $1`,
        [bookingId, BOOKING_TIME_ZONE, now]
    );
    return result.rows[0]?.before_start === true;
}

// PR-138 / FR-08: only called inside withLockedJoinRequest (booking lock then
// request lock held). The status condition makes a duplicate withdrawal a no-op.
// withdrawn_at is replaced by every withdrawal (latest only).
async function withdrawJoinRequest(bookingPlayerId, client) {
    const result = await client.query(
        `UPDATE booking_players
         SET status = 'withdrawn', withdrawn_at = clock_timestamp()
         WHERE id = $1 AND status IN ('pending', 'approved')
         RETURNING *`,
        [bookingPlayerId]
    );
    return result.rows[0] || null;
}

/**
 * PR-138 / FR-08: a player who withdrew asks again. The SAME row goes back to
 * 'pending' (UNIQUE (booking_id, player_id) forbids a second row) and keeps
 * withdrawn_at. Same lock order as approval/withdrawal: booking, then request.
 * Everything is re-checked under the locks. Returns { joinRequest } or
 * { error: 'not-found' | 'booking-unavailable' | 'not-withdrawn' | 'started' | 'full' }.
 */
async function reRequestAfterWithdrawal(bookingId, playerId, { now = null } = {}) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const booking = (await client.query(
            'SELECT * FROM bookings WHERE id = $1 FOR UPDATE', [bookingId]
        )).rows[0];
        if (!booking) { await client.query('ROLLBACK'); return { error: 'not-found' }; }
        const row = (await client.query(
            'SELECT * FROM booking_players WHERE booking_id = $1 AND player_id = $2 FOR UPDATE',
            [bookingId, playerId]
        )).rows[0];
        let error = null;
        if (!row) error = 'not-found';
        else if (row.status !== 'withdrawn') error = 'not-withdrawn';
        else if (booking.status !== 'approved') error = 'booking-unavailable';
        else if (!await isBeforeStart(client, bookingId, now)) error = 'started';
        else if (await countApprovedPlayers(bookingId, client) >= MAX_PLAYERS_PER_BOOKING - 1) error = 'full';
        if (error) { await client.query('ROLLBACK'); return { error }; }
        const updated = await client.query(
            `UPDATE booking_players SET status = 'pending', requested_at = clock_timestamp()
             WHERE id = $1 AND status = 'withdrawn' RETURNING *`,
            [row.id]
        );
        await client.query('COMMIT');
        return { joinRequest: updated.rows[0] };
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}

async function findJoinRequestById(bookingPlayerId) {
  const result = await pool.query(
    `SELECT *
     FROM booking_players
     WHERE id = $1`,
    [bookingPlayerId]
  );
  
  return result.rows[0] || null;
}

module.exports = {
  MAX_PLAYERS_PER_BOOKING,
  findJoinRequestsByPlayerForBookings,
  createBooking,
  findBookingsForCourtOnDate,
  findBookingsForCourtOnDateDetailed,
  findBookingsForPlayer,
  findBookingById,
  updateBookingStatus,
  cancelBooking,
  approveBookingAndCancelOthers,
  countApprovedPlayers,
  findApprovedPlayersForBooking,
  findPendingJoinRequestsForOwner,
  findJoinRequestsByPlayer,
  requestToJoinBooking,
  respondToJoinRequest,
  withdrawJoinRequest,
  reRequestAfterWithdrawal,
  isBeforeStart,
  withLockedJoinRequest,
  findJoinRequestById,
};
