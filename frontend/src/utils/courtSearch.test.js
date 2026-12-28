// Run with: node --test frontend/src/utils/courtSearch.test.js
// PR-136: city options, seat counts and the "latest request wins" gate.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCityOptions,
  createRequestGate,
  matchCityOption,
  normalizeCity,
  sameCity,
  slotSeatCount,
} from './courtSearch.js';

test('normalizeCity trims and tolerates non-strings', () => {
  assert.equal(normalizeCity('  Cebu '), 'Cebu');
  assert.equal(normalizeCity(undefined), '');
  assert.equal(normalizeCity(null), '');
  assert.equal(normalizeCity(42), '');
});

test('sameCity ignores case and surrounding spaces, never matches blanks', () => {
  assert.equal(sameCity(' cebu', 'CEBU '), true);
  assert.equal(sameCity('Cebu', 'Davao'), false);
  assert.equal(sameCity('', ''), false);
  assert.equal(sameCity(undefined, undefined), false);
});

test('buildCityOptions: one entry per city, server spelling wins, sorted A-Z', () => {
  const options = buildCityOptions(['Manila', 'Davao', 'davao', ' Cebu '], ' DAVAO');
  assert.deepEqual(options, ['Cebu', 'Davao', 'Manila']);
});

test('buildCityOptions keeps a home city that has no courts selectable', () => {
  assert.deepEqual(buildCityOptions(['Davao'], 'Baguio'), ['Baguio', 'Davao']);
});

test('buildCityOptions copes with a missing list and blank home', () => {
  assert.deepEqual(buildCityOptions(undefined, ''), []);
  assert.deepEqual(buildCityOptions(['', '  ', 'Cebu'], undefined), ['Cebu']);
});

test('matchCityOption returns the option spelling so the select value matches', () => {
  assert.equal(matchCityOption(['Cebu', 'Davao'], ' davao '), 'Davao');
  assert.equal(matchCityOption(['Cebu'], ' Baguio '), 'Baguio');
});

// PR-136 (QA F05 / Argus F01): the dashboard labels the home city with
// matchCityOption(options, homeCity), so a profile saved as 'cEBU' reads 'Cebu'
// in the tooltip and the "not your home city" notice, like the picker.
test('home city label uses the picker spelling, also when booking elsewhere', () => {
  const home = normalizeCity('  cEBU ');
  const options = buildCityOptions(['Cebu', 'Davao'], home);
  assert.equal(matchCityOption(options, home), 'Cebu');
  assert.equal(`(not your home city, ${matchCityOption(options, home)})`, '(not your home city, Cebu)');
  // Home city with no courts: the profile spelling is the only one there is.
  assert.equal(matchCityOption(buildCityOptions(['Davao'], 'bAGUIO'), 'bAGUIO'), 'bAGUIO');
  // Repeated use gives the same answer.
  assert.equal(matchCityOption(options, home), 'Cebu');
});

test('slotSeatCount: outsiders use playerCount, members derive it from the roster', () => {
  assert.equal(slotSeatCount({ playerCount: 3 }), 3); // outsider: no players array
  assert.equal(slotSeatCount({ playerCount: 3, players: [{}, {}] }), 3);
  assert.equal(slotSeatCount({ players: [{}, {}] }), 3); // owner + 2 approved
  assert.equal(slotSeatCount({ status: 'available' }), null);
  assert.equal(slotSeatCount(undefined), null);
});

test('gate: only the newest request is current', () => {
  const gate = createRequestGate();
  const first = gate.start();
  const second = gate.start();
  assert.equal(gate.isCurrent(first), false);
  assert.equal(gate.isCurrent(second), true);
});

test('gate: A -> B -> A - the first A reply stays stale even though the city is A again', async () => {
  const gate = createRequestGate();
  const shown = [];
  const replies = {};
  const fetchCity = (name) =>
    new Promise((resolve) => { (replies[name] ||= []).push(resolve); });

  async function search(name) {
    const id = gate.start();
    const result = await fetchCity(name);
    if (gate.isCurrent(id)) shown.push(result);
  }

  const a1 = search('A');
  const b = search('B');
  const a2 = search('A');
  replies.A[1]('A-fresh');   // newest A answers first
  replies.B[0]('B');         // then B (stale)
  replies.A[0]('A-old');     // then the original A (stale)
  await Promise.all([a1, b, a2]);
  assert.deepEqual(shown, ['A-fresh']);
});

test('gate: invalidate() makes everything in flight stale, repeatedly', () => {
  const gate = createRequestGate();
  for (let round = 0; round < 3; round += 1) {
    const id = gate.start();
    gate.invalidate(); // account switch / city change / unmount
    assert.equal(gate.isCurrent(id), false);
    const fresh = gate.start();
    assert.equal(gate.isCurrent(fresh), true);
  }
});

// PR-136 (Argus Medium / QA F01): a booking or Pasalo action that finishes after
// the player switched city or court must not reload the old court's slots.
// Models the dashboard's wiring: the view gate is invalidated on every city /
// court / date change; an action records token() first and refreshes only if
// that id is still current.
test('a delayed action refreshes slots only while its view is still current', () => {
  const view = createRequestGate();
  const refreshed = [];
  const startAction = (court) => {
    const ctx = view.token();
    return () => { if (view.isCurrent(ctx)) refreshed.push(court); };
  };

  // Same court and date: refresh runs (success path).
  startAction('cebu-1')();
  assert.deepEqual(refreshed, ['cebu-1']);

  // Action in flight, then a city switch and another court: refresh skipped.
  const delayed = startAction('cebu-1');
  view.invalidate(); // city change
  view.invalidate(); // new court selected
  delayed();
  assert.deepEqual(refreshed, ['cebu-1']);

  // Repeated use: an action begun on the new view still refreshes.
  startAction('davao-1')();
  assert.deepEqual(refreshed, ['cebu-1', 'davao-1']);

  // A -> B -> A back to the same court is still a different view.
  const first = startAction('cebu-1');
  view.invalidate();
  view.invalidate();
  first();
  assert.deepEqual(refreshed, ['cebu-1', 'davao-1']);
});

test('gate token() reports the current id without starting a request', () => {
  const gate = createRequestGate();
  const id = gate.start();
  assert.equal(gate.token(), id);
  assert.equal(gate.token(), id);
  gate.invalidate();
  assert.equal(gate.isCurrent(id), false);
});
