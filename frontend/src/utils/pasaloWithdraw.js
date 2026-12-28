// PR-138 (FR-14, UC-05-04): "Pasalo Back Out" - presentation rules for a
// player's own outgoing Pasalo requests. Pure functions so they can be tested
// with `node --test` without a browser.
//
// The SERVER is the authority (it judges the start time after taking its
// locks, in BOOKING_TIME_ZONE). Everything here only decides what to OFFER;
// a button shown a moment too long just gets a clear rejection.

// Same default as the backend's BOOKING_TIME_ZONE. The Manila offset is fixed
// (UTC+8, no daylight saving), which keeps this free of any date library.
const MANILA_OFFSET_HOURS = 8;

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
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(req.booking_date ?? ''));
  if (!match || !Number.isInteger(req.start_hour)) return false;
  const [, y, m, d] = match.map(Number);
  // Wall-clock start in Manila, expressed as a UTC instant.
  const startUtc = Date.UTC(y, m - 1, d, req.start_hour - MANILA_OFFSET_HOURS);
  return now.getTime() >= startUtc;
}

/** Offer the button only for pending/approved requests that have not started. */
export function canWithdraw(req, now = new Date()) {
  return withdrawLabel(req.status) !== null && !hasStarted(req, now);
}
