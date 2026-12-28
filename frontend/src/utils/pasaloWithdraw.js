// PR-138 (FR-14, UC-05-04): "Pasalo Back Out" - presentation rules for a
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
