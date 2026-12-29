// PR-138: run with `node --test frontend/src/utils/pasaloWithdraw.test.js`
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canWithdraw, hasStarted, isOutcomeUncertain, markOutgoingWithdrawn, stripRosterForBooking,
  withdrawConfirmation, withdrawLabel,
} from './pasaloWithdraw.js';

// The server sends `starts_at` (absolute instant) and `booking_status`.
// 2026-12-30 10:00 in Manila (UTC+8) is 02:00 UTC.
const req = (status, extra = {}) => ({
  status, court_name: 'Court A', booking_date: '2026-12-30T00:00:00.000Z', start_hour: 10,
  booking_status: 'approved', starts_at: '2026-12-30T02:00:00.000Z', ...extra,
});
const at = (iso) => new Date(iso);

test('labels: pending withdraws, approved leaves, others nothing', () => {
  assert.equal(withdrawLabel('pending'), 'Withdraw request');
  assert.equal(withdrawLabel('approved'), 'Leave game');
  assert.equal(withdrawLabel('disapproved'), null);
  assert.equal(withdrawLabel('withdrawn'), null);
});

test('deadline is exclusive: one second before offers, the start does not', () => {
  assert.equal(canWithdraw(req('pending'), at('2026-12-30T01:59:59Z')), true);
  assert.equal(canWithdraw(req('pending'), at('2026-12-30T02:00:00Z')), false);
  assert.equal(canWithdraw(req('approved'), at('2026-12-30T05:00:00Z')), false);
});

test('deadline follows the server instant, not a hardcoded UTC+8 (ARG-03)', () => {
  // Server configured with BOOKING_TIME_ZONE=UTC: 10:00 local is 10:00Z.
  const utc = req('approved', { starts_at: '2026-12-30T10:00:00.000Z' });
  assert.equal(canWithdraw(utc, at('2026-12-30T03:00:00Z')), true); // still 7h left
  assert.equal(canWithdraw(utc, at('2026-12-30T09:59:59Z')), true);
  assert.equal(canWithdraw(utc, at('2026-12-30T10:00:00Z')), false);
  // A zone ahead of Manila: 10:00 at UTC+9 is 01:00Z, so 01:30Z is too late.
  const ahead = req('approved', { starts_at: '2026-12-30T01:00:00.000Z' });
  assert.equal(canWithdraw(ahead, at('2026-12-30T01:30:00Z')), false);
});

test('cancelled or unknown booking status offers nothing (ARG-02)', () => {
  const early = at('2026-12-01T00:00:00Z');
  assert.equal(canWithdraw(req('pending', { booking_status: 'cancelled' }), early), false);
  assert.equal(canWithdraw(req('approved', { booking_status: 'cancelled' }), early), false);
  assert.equal(canWithdraw(req('pending', { booking_status: 'pending' }), early), false);
  assert.equal(canWithdraw(req('pending', { booking_status: undefined }), early), false);
});

test("the server's own can_withdraw=false is respected", () => {
  assert.equal(canWithdraw(req('pending', { can_withdraw: false }), at('2026-12-01T00:00:00Z')), false);
  assert.equal(canWithdraw(req('pending', { can_withdraw: true }), at('2026-12-01T00:00:00Z')), true);
});

test('disapproved and withdrawn are never offered, however early', () => {
  assert.equal(canWithdraw(req('disapproved'), at('2026-12-01T00:00:00Z')), false);
  assert.equal(canWithdraw(req('withdrawn'), at('2026-12-01T00:00:00Z')), false);
});

test('unreadable start leaves the timing decision to the server', () => {
  assert.equal(hasStarted({ starts_at: null }), false);
  assert.equal(hasStarted({}), false);
  assert.equal(hasStarted({ starts_at: 'not a date' }), false);
});

test('repeated calls give the same answer; confirmation names the court and date', () => {
  const r = req('approved');
  const now = at('2026-12-29T00:00:00Z');
  assert.equal(canWithdraw(r, now), canWithdraw(r, now));
  assert.match(withdrawConfirmation('approved', r), /Leave the game at Court A on 2026-12-30/);
  assert.match(withdrawConfirmation('pending', r), /Withdraw your request/);
});

// --- Review fixes: ARG-01 (privacy after a lost reply) and QA M1 (stale row) ---

test('ARG-01: only a 4xx answer proves nothing was committed', () => {
  assert.equal(isOutcomeUncertain(Object.assign(new Error('x'), { status: 403 })), false);
  assert.equal(isOutcomeUncertain(Object.assign(new Error('x'), { status: 400 })), false);
  // ARG-05: 409 (already withdrawn elsewhere / request changed) and 404 are uncertain.
  assert.equal(isOutcomeUncertain(Object.assign(new Error('x'), { status: 409 })), true);
  assert.equal(isOutcomeUncertain(Object.assign(new Error('x'), { status: 404 })), true);
  assert.equal(isOutcomeUncertain(Object.assign(new Error('x'), { status: 500 })), true);
  assert.equal(isOutcomeUncertain(new TypeError('Failed to fetch')), true); // lost reply
  assert.equal(isOutcomeUncertain(undefined), true);
});

const rosterSlot = {
  startHour: 10, status: 'mine-approved', bookingId: 'b1', playerCount: 5,
  ownerName: 'Owner', ownerPhotoUrl: '/o.png', players: [{ full_name: 'P' }],
};

test('ARG-01: committed withdrawal + lost reply + failed reload leaves a count-only slot', () => {
  // The handler strips the roster for an uncertain outcome; the reload that
  // would restore it then fails, so this is what stays on screen.
  const [s, other] = stripRosterForBooking([rosterSlot, { startHour: 11, bookingId: 'b2', players: [1] }], 'b1', 0, 8);
  assert.deepEqual(Object.keys(s).sort(), ['bookingId', 'playerCount', 'startHour', 'status']);
  assert.equal(s.playerCount, 5);
  assert.deepEqual(other.players, [1]); // other bookings untouched
});

test('confirmed departure frees one seat; a full booking is not offered Join', () => {
  assert.equal(stripRosterForBooking([rosterSlot], 'b1', 1, 8)[0].playerCount, 4);
  const full = stripRosterForBooking([{ ...rosterSlot, playerCount: 8 }], 'b1', 0, 8)[0];
  assert.equal(full.status, 'mine-join-withdrawn');
  assert.equal(stripRosterForBooking([{ ...rosterSlot, playerCount: 0 }], 'b1', 1, 8)[0].playerCount, 0);
});

test('M1: a confirmed withdrawal shows withdrawn with no button, even if the reload fails', () => {
  const list = [req('approved', { id: 'r1', can_withdraw: true }), req('pending', { id: 'r2' })];
  const next = markOutgoingWithdrawn(list, 'r1');
  assert.equal(next[0].status, 'withdrawn');
  assert.equal(canWithdraw(next[0], at('2026-12-30T01:00:00Z')), false);
  assert.equal(next[1].status, 'pending');
  assert.equal(list[0].status, 'approved'); // input not mutated
  assert.deepEqual(markOutgoingWithdrawn(next, 'r1'), next); // repeat is harmless
});

test('ARG-05: duplicate withdrawal (409) + failed reload leaves a count-only slot', () => {
  const err = Object.assign(new Error('already withdrawn'), { status: 409 });
  assert.equal(isOutcomeUncertain(err), true); // the handler strips the roster
  const [s] = stripRosterForBooking([rosterSlot], 'b1', 0, 8);
  assert.deepEqual(Object.keys(s).sort(), ['bookingId', 'playerCount', 'startHour', 'status']);
  assert.equal(s.playerCount, 5); // no seat change; the reload corrects it
});
