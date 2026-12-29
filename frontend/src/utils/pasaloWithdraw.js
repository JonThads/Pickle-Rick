// PR-138 (FR-15, UC-05-04): "Pasalo Back Out" - presentation rules for a
// player's own outgoing Pasalo requests. Pure functions so they can be tested
// with `node --test` without a browser.
//
// The SERVER is the authority (it judges the start time after taking its
// locks, in BOOKING_TIME_ZONE). Everything here only decides what to OFFER;
// a button shown a moment too long just gets a clear rejection.

// The start time is NOT computed here: the server reads the booking's wall-clock
// start in its configured BOOKING_TIME_ZONE and sends it as the absolute
// instant `starts_at` (ARG-03), so no time zone is hardcoded in the browser.

/** Button label for a request status, or null when nothing can be withdrawn. */
export function withdrawLabel(status) {
  if (status === 'pending') return 'Withdraw request';
  if (status === 'approved') return 'Leave game';
  return null; // disapproved and withdrawn requests cannot back out
}

/** Confirmation text; cancelling the confirmation must change nothing. */
export function withdrawConfirmation(status, req) {
  const where = `${req.court_name} on ${String(req.booking_date).slice(0, 10)}`;
  return status === 'approved'
    ? `Leave the game at ${where}? Your seat will be released.`
    : `Withdraw your request for ${where}?`;
}

/**
 * Has the booking's start passed (inclusive: at the start is already too late)?
 * `now` is injectable for tests. Returns false when the date is unreadable, so
 * the server decides.
 */
export function hasStarted(req, now = new Date()) {
  if (!req.starts_at) return false;
  const startMs = new Date(req.starts_at).getTime();
  if (Number.isNaN(startMs)) return false;
  return now.getTime() >= startMs;
}

/**
 * ARG-01: did the withdrawal PATCH end with an answer that proves nothing was
 * committed? A refusal from the server (4xx) is such an answer. No status at
 * all (network drop, lost reply) or a 5xx means the server may have committed
 * the departure, so the outcome is UNCERTAIN and the roster must be hidden.
 */
export function isOutcomeUncertain(err) {
  // ARG-05: only 400 (malformed) and 403 (not the requester) say nothing about
  // membership. A 404/409 can mean the request was already withdrawn in another
  // tab or changed since it was loaded, so the roster must stay hidden until an
  // availability reply confirms this player is still a member.
  const status = err?.status;
  return !(status === 400 || status === 403);
}

/**
 * Pure: the outgoing list after a confirmed withdrawal (M1). The row shows
 * "withdrawn" and loses its button at once, even if the reload then fails.
 */
export function markOutgoingWithdrawn(outgoing, requestId) {
  return outgoing.map((r) =>
    r.id === requestId ? { ...r, status: 'withdrawn', can_withdraw: false } : r);
}

/**
 * Pure: availability slots with the roster of one booking removed - count only,
 * no owner name/photo, no players. `seatsFreed` is 1 for a confirmed departure
 * from an approved request, 0 for a pending request or an uncertain outcome
 * (the reload that follows corrects the count). A full booking is never offered
 * Join (ARG-04). `maxPlayers` is the booking capacity.
 */
export function stripRosterForBooking(slots, bookingId, seatsFreed, maxPlayers, membershipUnconfirmed = false) {
  return slots.map((s) => {
    if (s.bookingId !== bookingId) return s;
    const playerCount = Math.max(0, (s.playerCount ?? 1) - seatsFreed);
    // M4: while membership is UNCERTAIN (a refused or lost withdrawal whose
    // reload has not answered) the slot is count-only and NOT actionable. Join
    // would be wrong: the player may still be an approved member, or the start
    // time may have passed. Join returns only from a server reply.
    const status = membershipUnconfirmed
      ? SLOT_MEMBERSHIP_UNCONFIRMED
      : (playerCount >= maxPlayers ? 'mine-join-withdrawn' : 'approved');
    return { startHour: s.startHour, status, bookingId: s.bookingId, playerCount };
  });
}

/** Slot status while membership is unknown: count only, no click action, no Join. */
export const SLOT_MEMBERSHIP_UNCONFIRMED = 'membership-unconfirmed';

// M3 (AC-07): other tabs of the same account must drop a cached roster the
// moment this tab leaves a game. The message carries no names or photos.
export const MEMBERSHIP_CHANNEL = 'pickle-rick-pasalo-membership';

export function membershipChangeMessage(userId, bookingId) {
  return { type: 'membership-changed', userId: String(userId ?? ''), bookingId: String(bookingId ?? '') };
}

/** True only for a well-formed message about THIS account (never another user's). */
export function isOwnMembershipChange(msg, userId) {
  return Boolean(msg) && msg.type === 'membership-changed'
    && userId != null && msg.userId === String(userId) && msg.bookingId !== '';
}

/**
 * Offer the button only for pending/approved requests on an APPROVED booking
 * that has not started (ARG-02: cancelled bookings offer nothing). A missing
 * booking_status is treated as "not known to be approved", so it is not offered.
 * `can_withdraw === false` is the server's own verdict at load time.
 */
export function canWithdraw(req, now = new Date()) {
  return withdrawLabel(req.status) !== null
    && req.booking_status === 'approved'
    && req.can_withdraw !== false
    && !hasStarted(req, now);
}
