// PR-138: run with `node --test frontend/src/utils/pasaloWithdraw.test.js`
import test from 'node:test';
import assert from 'node:assert/strict';
import { canWithdraw, hasStarted, withdrawConfirmation, withdrawLabel } from './pasaloWithdraw.js';

// 2026-12-30 10:00 in Manila (UTC+8) is 02:00 UTC.
const req = (status, extra = {}) => ({
  status, court_name: 'Court A', booking_date: '2026-12-30T00:00:00.000Z', start_hour: 10, ...extra,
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

test('disapproved and withdrawn are never offered, however early', () => {
  assert.equal(canWithdraw(req('disapproved'), at('2026-12-01T00:00:00Z')), false);
  assert.equal(canWithdraw(req('withdrawn'), at('2026-12-01T00:00:00Z')), false);
});

test('unreadable dates leave the decision to the server', () => {
  assert.equal(hasStarted({ booking_date: null, start_hour: 10 }), false);
  assert.equal(hasStarted({ booking_date: '2026-12-30', start_hour: undefined }), false);
});

test('repeated calls give the same answer; confirmation names the court and date', () => {
  const r = req('approved');
  const now = at('2026-12-29T00:00:00Z');
  assert.equal(canWithdraw(r, now), canWithdraw(r, now));
  assert.match(withdrawConfirmation('approved', r), /Leave the game at Court A on 2026-12-30/);
  assert.match(withdrawConfirmation('pending', r), /Withdraw your request/);
});
