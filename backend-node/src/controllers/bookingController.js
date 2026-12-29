// =============================================================================
// Booking controller
// =============================================================================
// Covers BR-03, BR-04, FR-02 to FR-08, UC-05-01, UC-05-02, UC-05-03, and the "Pasalo" rules.

const Booking = require('../models/Booking');
const Court = require('../models/Court');
const { loadOwnedCourtOr403 } = require('../utils/courtOwnership');

// PR-138 (ARG-03): reject a malformed id with 400 before any lock or query, so
// PostgreSQL never raises "invalid input syntax for type uuid" (a 500 + log noise).
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * POST /api/bookings  (any logged-in player)
 * FR-03/FR-04: the court's `approval_type` decides whether the new booking
 * is immediately "approved" or sits as "pending" until the admin acts on it.
 */

async function createBooking(req, res, next) {
    try {
        const { courtId, bookingDate, startHour } = req.body;
        if (!courtId || ! bookingDate || startHour == null) {
            return res.status(400).json({ error: 'courtId, bookingDate, and startHour are required' });
        }

        const court = await Court.findCourtById(courtId);
        if (!court) {
            return res.status(404).json({ error: 'Court not found' });
        }

        // PR-17 / FR-06 / NFR-02: the approved-slot guard applies to every
        // player; the duplicate-request guard also blocks this player's own
        // pending request. The model repeats both checks under a court lock.
        // Different players' pending requests currently coexist. Business
        // Rules forbid this, while UC-05-03 (Admin) assumes it: the project owner must
        // resolve that policy. Pasalo joins are a separate flow (FR-08).
        const existing = await Booking.findBookingsForCourtOnDate(courtId, bookingDate);
        // PR-13 / FR-06: pending inserts do not hit the approved-only unique
        // index. Check all players' approved bookings, not just this player's.
        if (existing.some(b => b.start_hour === Number(startHour) && b.status === 'approved')) {
            return res.status(409).json({ error: 'This slot is already approved' });
        }
        const alreadyRequested = existing.some(
            (b) => b.start_hour === Number(startHour) && b.booked_by === req.user.id && b.status !== 'cancelled'
        );
        if (alreadyRequested) {
            return res.status(409).json({ error: 'You already have a request for this slot' });
        }

        // FR-02/FR-03/FR-04: this single line is the entire "auto vs manual
        // approval" business rule - everything else in the app just reacts to
        // whatever status ends up here.

        const status = court.approval_type === 'auto' ? 'approved' : 'pending';

        const booking = await Booking.createBooking({
            courtId,
            bookedBy: req.user.id,
            bookingDate,
            startHour,
            status,
        });

        // A concurrent request may have won after the controller's read.
        // The model rechecks under the shared court lock before inserting.
        if (!booking) {
            return res.status(409).json({ error: 'This slot is already approved or you already have a request for it' });
        }

        res.status(201).json({ booking });
    } catch (error) {

        // The partial index rejects competing APPROVED rows only; it does
        // not reject pending requests. See the explicit FR-06 guard above.
        next(error);
    }
}

/**
 * GET /api/bookings/court/:courtId?date=YYYY-MM-DD  (admin view - UC-05-03 step 2)
 */

async function listBookingsForCourt(req, res, next) {
    try {
        const { courtId } = req.params;
        const { date } = req.query;
        if (!date) {
            return res.status(400).json({ error: 'date query param (YYYY-MM-DD) is required' });
        }

        // PR-12 / BR-05: authorize before loading players' booking details.
        if (!await loadOwnedCourtOr403(req, res, courtId)) return;

        // Detailed (joined to the owner's profile) so the Admin court-detail
        // accordion can show who requested/holds each slot, plus that
        // booking's approved Pasalo participants.
        const bookings = await Booking.findBookingsForCourtOnDateDetailed(courtId, date);
        const withPlayers = await Promise.all(
            bookings.map(async (booking) => ({
                ...booking,
                players: booking.status === 'approved' ? await Booking.findApprovedPlayersForBooking(booking.id) : [],
            }))
        );

        res.json({ bookings: withPlayers });
    } catch (error) {
        next(error);
    }
}

/**
 * GET /api/bookings/mine  (any logged-in player)
 * BR-06: "My Bookings" page.
 */

async function listMyBookings(req, res, next) {
    try {
        const bookings = await Booking.findBookingsForPlayer(req.user.id);
        // Attach each approved booking's Pasalo participants, so "My
        // Bookings" can show who else is playing.
        const withPlayers = await Promise.all(
            bookings.map(async (booking) => ({
                ...booking,
                players: booking.status === 'approved' ? await Booking.findApprovedPlayersForBooking(booking.id) : [],
            }))
        );
        res.json({ bookings: withPlayers });
    } catch (error) {
        next(error);
    }
}

/**
 * PATCH /api/bookings/:id/approve  (admin only)
 * UC-05-03 (Admin flow): current behavior approves one player's booking and
 * cancels other pending bookings for that slot (Result step 3). This does
 * not settle whether competing initial requests should be allowed; see the
 * unresolved Business Rules/use-case conflict above (PR-17 / NFR-02).
 * The controller authorizes the actor; the model keeps both SQL updates
 * on one transaction (PR-15).
 */

async function approveBooking(req, res, next) {
    try {
        const { id } = req.params;
        const booking = await Booking.findBookingById(id);
        if (!booking) {
            return res.status(404).json({ error: 'Booking not found' });
        }

        if (!await loadOwnedCourtOr403(req, res, booking.court_id)) return;

        // PR-33 / FR-13: the model only approves a PENDING booking, and writes
        // the approval + competitor-cancellation notifications in the same
        // transaction. A null result means nothing changed (and nothing was
        // notified): the booking was already approved/cancelled, e.g. a
        // repeated click or a competing admin action.
        const approved = await Booking.approveBookingAndCancelOthers(id, booking.court_id);
        if (!approved) {
            const current = await Booking.findBookingById(id);
            if (!current) {
                return res.status(404).json({ error: 'Booking not found' });
            }
            return res.status(409).json({ error: 'This booking is no longer pending' });
        }

        res.json({ booking: approved });

    } catch (error) {
        next(error);
    }
}

/**
 * PATCH /api/bookings/:id/cancel  (admin OR the player who owns the booking)
 * BRD Business Process: "Cancellation of user bookings by the Admins".
 */

async function cancelBooking(req, res, next) {
    try {
        const { id } = req.params;
        const booking = await Booking.findBookingById(id);
        if (!booking) {
            return res.status(404).json({ error: 'Booking not found' });
        }

        const isOwner = booking.booked_by === req.user.id;
        const isAdmin = req.user.role === 'admin';

        // PR-12 / NFR-03: admins manage only their own courts. Players
        // retain the existing right to cancel their own reservation.
        if (isAdmin && !await loadOwnedCourtOr403(req, res, booking.court_id)) return;

        if (!isOwner && !isAdmin) {
            return res.status(403).json({ error: 'You do not have permission to cancel this booking' });
        }

        // PR-33 / FR-13: notify the player only when an ADMIN cancels someone
        // else's booking. A player cancelling their own booking (or an admin
        // cancelling their own) tells nobody they did not already know.
        const cancelled = await Booking.cancelBooking(id, { notifyOwner: isAdmin && !isOwner });
        if (!cancelled) {
            return res.status(404).json({ error: 'Booking not found' });
        }
        res.json({ booking: cancelled });
    } catch (error) {
        next(error);
    }
}

// -----------------------------------------------------------------------------
// "Pasalo" join requests
// -----------------------------------------------------------------------------

/**
 * POST /api/bookings/:id/join  (any logged-in player wanting to "pasalo" in)
 * FR-08 / Business Rules doc.
 */

async function requestToJoin(req, res, next) {
    try {
        const { id } = req.params;
        if (!UUID_PATTERN.test(id)) {
            return res.status(400).json({ error: 'Invalid booking id' });
        }
        const booking = await Booking.findBookingById(id);
        if (!booking) {
            return res.status(404).json({ error: 'Booking not found' });
        }

        // PR-138 (ARG-01): the owner already holds a seat; asking to join their
        // own booking is meaningless and would create a row they could withdraw.
        if (booking.booked_by === req.user.id) {
            return res.status(409).json({ error: 'You cannot request to join your own booking' });
        }

        // MAX_PLAYERS_PER_BOOKING counts the booking OWNER too (BR: "max 8
        // players in that timeslot"), but countApprovedPlayers only counts
        // booking_players rows (joiners) - so the joiner cap is one less.
        const approvedCount = await Booking.countApprovedPlayers(id);
        if (approvedCount >= Booking.MAX_PLAYERS_PER_BOOKING - 1) {
            return res.status(409).json({ error: 'This booking already has the maximum of 8 players' });
        }

        // PR-118: explicit message instead of the generic duplicate-entry 409.
        const existing = await Booking.findJoinRequestsByPlayerForBookings(req.user.id, [id]);
        if (existing.length > 0) {
            // PR-138: a player who backed out may ask again; the model reuses
            // the row as a new pending request under the booking lock. A
            // disapproved (or pending/approved) player still gets the 409.
            if (existing[0].status === 'withdrawn') {
                const again = await Booking.reRequestAfterWithdrawal(id, req.user.id);
                const messages = {
                    'booking-unavailable': 'This booking is not open for join requests',
                    started: 'This booking has already started',
                    full: 'This booking already has the maximum of 8 players',
                    'not-withdrawn': 'You have already requested to join this booking',
                    'not-found': 'Booking not found',
                };
                if (again.error) {
                    return res.status(again.error === 'not-found' ? 404 : 409).json({ error: messages[again.error] });
                }
                return res.status(201).json({ joinRequest: again.joinRequest });
            }
            return res.status(409).json({ error: 'You have already requested to join this booking' });
        }

        const joinRequest = await Booking.requestToJoinBooking(id, req.user.id);
        res.status(201).json({ joinRequest });
    } catch (error) {
        next(error);
    }
}

/**
 * PATCH /api/bookings/join-requests/:joinRequestId
 * Body: { approve: true | false }
 * Only the original booker (booking.booked_by) may approve/disapprove -
 * that check is what makes this "Player A approves Player B", not an admin
 * action.
 */

// PR-138 (ARG-04, ARG-06): the optional `requestedAt` a client echoes to say
// which request generation it was looking at. A row is reused by re-requesting,
// so the row id alone cannot tell an old request from its replacement.
// Validated as a STRING in strict ISO-8601 form (with a zone) BEFORE any Date is
// built, so JavaScript's looser date parsing ("Jan 1 2030", numbers) is never used.
// Returns { value: Date|null } or { invalid: true }; absent/null means "not sent"
// (older clients), in which case no generation check is made.
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;
function parseRequestedAt(raw) {
    if (raw === undefined || raw === null) return { value: null };
    if (typeof raw !== 'string' || !ISO_TIMESTAMP.test(raw)) return { invalid: true };
    const date = new Date(raw);
    return Number.isNaN(date.getTime()) ? { invalid: true } : { value: date };
}

// True when the row's current requested_at differs from the generation the
// client was shown (compared at millisecond precision, as JSON carries it).
function isStaleGeneration(expected, joinRequest) {
    return Boolean(expected)
        && Math.floor(new Date(joinRequest.requested_at).getTime()) !== expected.getTime();
}

async function respondToJoinRequest(req, res, next) {
    try {
        const { joinRequestId } = req.params;
        const { approve } = req.body;
        if (!UUID_PATTERN.test(joinRequestId)) {
            return res.status(400).json({ error: 'Invalid join request id' });
        }

        // PR-138 (ARG-02): a request row is reused by re-requesting, so the row
        // id alone cannot tell an old request from its replacement. The owner's
        // client echoes the `requested_at` it was shown; if the row has since
        // been withdrawn and re-asked, the value differs and the decision is
        // refused with 409 instead of landing on the new request. Compared at
        // millisecond precision (what JSON/JS Dates carry; PostgreSQL keeps
        // microseconds). Optional for older clients; the dashboard should send it.
        const parsed = parseRequestedAt(req.body.requestedAt);
        if (parsed.invalid) {
            return res.status(400).json({ error: 'requestedAt must be an ISO timestamp' });
        }
        const expectedRequestedAt = parsed.value;

        // PR-123 / FR-08 / NFR-01: all decisions use the same booking lock
        // and connection, including rejections racing an approval. The owner
        // comes from the verified token, never a client-supplied user ID.
        const outcome = await Booking.withLockedJoinRequest(joinRequestId, async ({ client, booking, joinRequest }) => {
            if (!booking || !joinRequest) {
                return { status: 404, body: { error: 'Join request not found' } };
            }
            if (booking.booked_by !== req.user.id) {
                return { status: 403, body: { error: 'You do not have permission to approve/disapprove this join request' } };
            }
            if (joinRequest.status !== 'pending') {
                return { status: 409, body: { error: 'This join request is no longer pending' } };
            }
            // Checked under the locks, so it sees a re-request that just committed.
            if (isStaleGeneration(expectedRequestedAt, joinRequest)) {
                return { status: 409, body: { error: 'This join request has changed since you loaded it. Refresh and try again' } };
            }

            if (approve) {
                // COUNT includes joiners only; reserve the eighth place for
                // the original booker (FR-08 / Pasalo Rules).
                const approvedCount = await Booking.countApprovedPlayers(booking.id, client);
                if (approvedCount >= Booking.MAX_PLAYERS_PER_BOOKING - 1) {
                    return { status: 409, body: { error: 'This booking already has the maximum of 8 players' } };
                }
            }
            const updated = await Booking.respondToJoinRequest(joinRequestId, Boolean(approve), client);
            if (!updated) {
                return { status: 409, body: { error: 'This join request is no longer pending' } };
            }
            return { status: 200, body: { joinRequest: updated } };
        });
        res.status(outcome.status).json(outcome.body);
    } catch (error) {
        next(error);
    }
}

/**
 * PATCH /api/bookings/join-requests/:joinRequestId/withdraw  (the requester only)
 * PR-138 / FR-08: "Withdraw request" (pending) or "Leave game" (approved).
 * Uses the same booking-then-request lock as approval, so the two serialize:
 * approval first -> withdrawal then succeeds; withdrawal first -> approval 409s.
 * The start-time cutoff is judged with server time AFTER the locks, so a long
 * lock wait cannot let a withdrawal slip past the start. Rejections change nothing.
 * No automatic promotion of pending requests; capacity is simply recounted.
 */
async function withdrawJoinRequest(req, res, next) {
    try {
        const { joinRequestId } = req.params;
        if (!UUID_PATTERN.test(joinRequestId)) {
            return res.status(400).json({ error: 'Invalid join request id' });
        }
        // PR-138 (ARG-04): the dashboard sends the `requested_at` of the request
        // it showed. After re-requesting, a stale tab's confirmation no longer
        // matches and is refused with 409 instead of hitting the new request.
        const parsed = parseRequestedAt(req.body && req.body.requestedAt);
        if (parsed.invalid) {
            return res.status(400).json({ error: 'requestedAt must be an ISO timestamp' });
        }
        const expectedRequestedAt = parsed.value;
        const outcome = await Booking.withLockedJoinRequest(joinRequestId, async ({ client, booking, joinRequest }) => {
            if (!booking || !joinRequest) {
                return { status: 404, body: { error: 'Join request not found' } };
            }
            // Identity comes only from the verified JWT. Owners and strangers are refused.
            // The owner is refused explicitly too (ARG-01): even a row the owner
            // somehow holds on their own booking is not theirs to withdraw.
            if (joinRequest.player_id !== req.user.id || booking.booked_by === req.user.id) {
                return { status: 403, body: { error: 'You do not have permission to withdraw this join request' } };
            }
            // Checked under the locks, so it sees a re-request that just committed.
            if (isStaleGeneration(expectedRequestedAt, joinRequest)) {
                return { status: 409, body: { error: 'This join request has changed since you loaded it. Refresh and try again' } };
            }
            if (booking.status !== 'approved') {
                return { status: 409, body: { error: 'This booking is not open for changes to join requests' } };
            }
            if (!['pending', 'approved'].includes(joinRequest.status)) {
                return { status: 409, body: { error: `A ${joinRequest.status} join request cannot be withdrawn` } };
            }
            if (!await Booking.isBeforeStart(client, booking.id)) {
                return { status: 409, body: { error: 'This booking has already started, so you can no longer back out' } };
            }
            const updated = await Booking.withdrawJoinRequest(joinRequestId, client);
            if (!updated) {
                return { status: 409, body: { error: 'This join request can no longer be withdrawn' } };
            }
            return { status: 200, body: { joinRequest: updated } };
        });
        res.status(outcome.status).json(outcome.body);
    } catch (error) {
        next(error);
    }
}

/**
 * GET /api/bookings/join-requests/incoming  (any logged-in player)
 * Pending Pasalo requests on bookings I OWN - the ones I get to approve or
 * disapprove (FR-08).
 */

async function listIncomingJoinRequests(req, res, next) {
    try {
        const joinRequests = await Booking.findPendingJoinRequestsForOwner(req.user.id);
        res.json({ joinRequests });
    } catch (error) {
        next(error);
    }
}

/**
 * GET /api/bookings/join-requests/outgoing  (any logged-in player)
 * Pasalo requests I've SENT to join other players' bookings, with status.
 */

async function listOutgoingJoinRequests(req, res, next) {
    try {
        const joinRequests = await Booking.findJoinRequestsByPlayer(req.user.id);
        res.json({ joinRequests });
    } catch (error) {
        next(error);
    }
}

module.exports = {
  createBooking,
  listBookingsForCourt,
  listMyBookings,
  approveBooking,
  cancelBooking,
  requestToJoin,
  respondToJoinRequest,
  withdrawJoinRequest,
  listIncomingJoinRequests,
  listOutgoingJoinRequests,
};
