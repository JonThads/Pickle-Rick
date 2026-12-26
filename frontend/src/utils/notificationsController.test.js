// PR-33 / FR-13: frontend regression tests for the notifications controller.
// The frontend has no test framework, so these use Node's built-in runner:
//   node --test frontend/src/utils/notificationsController.test.js
// They drive the controller with deliberately reordered, hand-resolved
// responses, which is exactly what the reviews could only describe.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNotificationsController } from './notificationsController.js';

const note = (id, is_read = false) => ({ id, message: `m${id}`, is_read, created_at: '2026-12-26T00:00:00Z' });

/** A fake api whose calls stay pending until the test resolves/rejects them. */
function makeApi() {
  const calls = [];
  const pending = (name, args) =>
    new Promise((resolve, reject) => calls.push({ name, args, resolve, reject }));
  return {
    calls,
    listNotifications: (...args) => pending('list', args),
    markNotificationRead: (...args) => pending('read', args),
    markAllNotificationsRead: (...args) => pending('readAll', args),
    next: (name) => calls.filter((c) => c.name === name && !c.done).shift(),
  };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
const take = (api, index) => { const c = api.calls[index]; c.done = true; return c; };

async function loaded(api, token = 'tok-A') {
  const c = createNotificationsController(api, token);
  const first = c.load();
  take(api, 0).resolve({ notifications: [note(1), note(2)], unreadCount: 2, hasMore: false });
  await first;
  return c;
}

test('stale list response cannot undo a mark-as-read that finished first (AC-09, AC-17)', async () => {
  const api = makeApi();
  const c = await loaded(api);
  const refresh = c.load(); // list opened: GET #2 in flight, previous list still shown
  const marking = c.markRead(note(1)); // PATCH while GET #2 is outstanding
  take(api, 2).resolve({ unreadCount: 1 });
  await marking;
  assert.equal(c.getState().unreadCount, 1);
  // The OLDER GET now arrives, still showing both unread.
  take(api, 1).resolve({ notifications: [note(1), note(2)], unreadCount: 2, hasMore: false });
  await refresh;
  const s = c.getState();
  assert.equal(s.unreadCount, 1, 'count stays at the server answer for the mutation');
  assert.equal(s.notifications.find((n) => n.id === 1).is_read, true, 'item stays read');
});

test('a list that started during the mutation is also dropped (it may predate it)', async () => {
  const api = makeApi();
  const c = await loaded(api);
  const marking = c.markRead(note(1));
  const refresh = c.load(); // starts after PATCH was sent, before it answered
  take(api, 1).resolve({ unreadCount: 1 });
  await marking;
  take(api, 2).resolve({ notifications: [note(1), note(2)], unreadCount: 2, hasMore: false });
  await refresh;
  assert.equal(c.getState().unreadCount, 1);
  // The controller asks again for itself, and that answer is applied normally.
  assert.equal(api.calls.length, 4);
  take(api, 3).resolve({ notifications: [note(1, true), note(2)], unreadCount: 1, hasMore: false });
  await tick();
  assert.equal(c.getState().notifications[0].is_read, true);
});

test('mark-all-read is not undone by an older list or an older page', async () => {
  const api = makeApi();
  const c = await loaded(api);
  // The older page goes out BEFORE the refresh: loadMore() now refuses to start
  // while a first-page refresh is in flight (QA review, see notificationsPaging.test.js).
  const older = c.loadMore();
  const refresh = c.load();
  const all = c.markAllRead();
  take(api, 3).resolve({ updated: 2, unreadCount: 0 });
  await all;
  take(api, 2).resolve({ notifications: [note(1), note(2)], unreadCount: 2, hasMore: true });
  take(api, 1).resolve({ notifications: [note(3)], unreadCount: 2, hasMore: false });
  await Promise.all([refresh, older]);
  const s = c.getState();
  assert.equal(s.unreadCount, 0);
  assert.ok(s.notifications.every((n) => n.is_read));
  assert.equal(s.notifications.length, 2, 'stale older page not appended');
  assert.equal(s.loadingMore, false, 'older-page button is usable again');
});

test('QA M1: mark-all never shows a notification that arrived meanwhile as read; the reload settles it', async () => {
  const api = makeApi();
  const c = await loaded(api); // 1, 2 unread (call 0)
  const all = c.markAllRead(); // PATCH read-all = call 1
  // A new notification (id 3) arrives and a list refresh is requested while the PATCH is in flight.
  const refresh = c.load(); // call 2
  take(api, 2).resolve({ notifications: [note(3), note(1), note(2)], unreadCount: 3, hasMore: false });
  await refresh; // dropped as stale (a mutation is in flight)
  // Server processed read-all BEFORE id 3 existed: it reports 1 unread.
  take(api, 1).resolve({ updated: 2, unreadCount: 1 });
  await all;
  // A reload was started to settle the state (call 3); until it answers, 3 is NOT shown as read.
  assert.equal(api.calls.length, 4, 'authoritative reload requested after mark-all');
  assert.equal(c.getState().unreadCount, 1);
  take(api, 3).resolve({ notifications: [note(3), note(1, true), note(2, true)], unreadCount: 1, hasMore: false });
  await tick();
  const s = c.getState();
  assert.equal(s.unreadCount, 1);
  assert.equal(s.notifications.filter((n) => !n.is_read).length, s.unreadCount, 'list and count agree');
  assert.equal(s.notifications.find((n) => n.id === 3).is_read, false);
  // Repeated use: a second mark-all succeeds and the final state is all read.
  const again = c.markAllRead();
  take(api, 4).resolve({ updated: 1, unreadCount: 0 });
  await again;
  take(api, 5).resolve({ notifications: [note(3, true), note(1, true), note(2, true)], unreadCount: 0, hasMore: false });
  await tick();
  assert.equal(c.getState().unreadCount, 0);
  assert.ok(c.getState().notifications.every((n) => n.is_read));
});

test('QA M1: a failed reload after mark-all warns instead of claiming a settled list', async () => {
  const api = makeApi();
  const c = await loaded(api);
  const all = c.markAllRead();
  take(api, 1).resolve({ updated: 2, unreadCount: 0 });
  await all;
  take(api, 2).reject(new Error('blip'));
  await tick();
  assert.equal(c.getState().refreshError, 'blip');
  assert.equal(c.getState().unreadCount, 0);
});

test('repeated mark-as-read succeeds and the count stays stable', async () => {
  const api = makeApi();
  const c = await loaded(api);
  for (let i = 0; i < 2; i += 1) {
    const marking = c.markRead(note(1));
    take(api, api.calls.length - 1).resolve({ unreadCount: 1 });
    await marking;
  }
  assert.equal(c.getState().unreadCount, 1);
  assert.equal(c.getState().markingId, null);
});

test('a failed mark-as-read keeps the list and reports the error; retry works', async () => {
  const api = makeApi();
  const c = await loaded(api);
  const marking = c.markRead(note(1));
  take(api, 1).reject(new Error('boom'));
  await marking;
  assert.equal(c.getState().actionError, 'boom');
  assert.equal(c.getState().unreadCount, 2);
  assert.equal(c.getState().notifications[0].is_read, false);
  const retry = c.markRead(note(1)); // call 2 was the reload after the failure
  take(api, 3).resolve({ unreadCount: 1 });
  await retry;
  assert.equal(c.getState().actionError, '');
  assert.equal(c.getState().unreadCount, 1);
});

test('loading and error states are honest; a failed refresh keeps a shown list', async () => {
  const api = makeApi();
  const c = createNotificationsController(api, 'tok-A');
  assert.equal(c.getState().status, 'loading');
  const first = c.load();
  take(api, 0).reject(new Error('down'));
  await first;
  assert.equal(c.getState().status, 'error');
  assert.equal(c.getState().errorMessage, 'down');
  const retry = c.load();
  assert.equal(c.getState().status, 'loading');
  take(api, 1).resolve({ notifications: [], unreadCount: 0, hasMore: false });
  await retry;
  assert.equal(c.getState().status, 'ready');
  assert.equal(c.getState().notifications.length, 0, 'empty state');
  const refresh = c.load();
  take(api, 2).reject(new Error('blip'));
  await refresh;
  assert.equal(c.getState().status, 'ready', 'refresh failure does not blank a good list');
  assert.equal(c.getState().refreshError, 'blip', 'but the failure is reported, not silent');
  // Retrying (repeated use) succeeds and clears the warning.
  const again = c.load();
  take(api, 3).resolve({ notifications: [note(5)], unreadCount: 1, hasMore: false });
  await again;
  assert.equal(c.getState().refreshError, '');
  assert.equal(c.getState().notifications.length, 1);
});

test('failed refresh after a populated list keeps the list, warns, and fails again the same way', async () => {
  const api = makeApi();
  const c = await loaded(api); // two unread shown
  for (let i = 1; i <= 2; i += 1) {
    const refresh = c.load();
    take(api, i).reject(new Error(`down${i}`));
    await refresh;
    const s = c.getState();
    assert.equal(s.status, 'ready');
    assert.equal(s.refreshError, `down${i}`);
    assert.equal(s.notifications.length, 2, 'previous data preserved');
  }
});

test('a refresh that failed is not reported once the controller is disposed', async () => {
  const api = makeApi();
  const c = await loaded(api);
  const refresh = c.load();
  c.dispose();
  take(api, 1).reject(new Error('late'));
  await refresh;
  assert.equal(c.getState().refreshError, '');
});

test('two-tab account switch: A\'s late response never reaches B\'s screen; requests carry their own token', async () => {
  const api = makeApi();
  // Tab 1 shows player A; its list request is still in flight.
  const a = createNotificationsController(api, 'tok-A');
  const seenByA = [];
  a.subscribe((s) => seenByA.push(s));
  const aLoad = a.load();
  // Another tab switches account to B: tab 1 drops A's session and starts B's.
  a.dispose();
  const emittedBeforeSwitch = seenByA.length;
  const b =createNotificationsController(api, 'tok-B');
  const bLoad = b.load();
  assert.deepEqual(api.calls.map((c) => c.args.at(-1)), ['tok-A', 'tok-B'], 'each request pinned to its session token');
  // B's data arrives, then A's late answer.
  take(api, 1).resolve({ notifications: [note(10)], unreadCount: 1, hasMore: false });
  take(api, 0).resolve({ notifications: [note(99)], unreadCount: 7, hasMore: false });
  await Promise.all([aLoad, bLoad]);
  assert.deepEqual(b.getState().notifications.map((n) => n.id), [10]);
  assert.equal(b.getState().unreadCount, 1);
  assert.equal(seenByA.length, emittedBeforeSwitch, 'disposed controller emits nothing after the switch');
  assert.equal(a.getState().notifications.length, 0, 'A\'s late data was dropped');
});

test('a stale tab cannot mark the new account\'s notifications read', async () => {
  const api = makeApi();
  const a = await loaded(api, 'tok-A');
  const marking = a.markRead(note(1));
  a.dispose(); // session switched while the PATCH was in flight
  take(api, 1).resolve({ unreadCount: 0 });
  await marking;
  assert.equal(api.calls[1].args.at(-1), 'tok-A', 'PATCH was sent as A, never as the new account');
  assert.equal(a.getState().unreadCount, 2, 'a disposed controller applies nothing');
  // After disposal a stale button press is harmless: it still carries A's token.
  a.markAllRead();
  assert.equal(api.calls.at(-1).args.at(-1), 'tok-A');
});

test('marking read during a refresh fetches again, so a new arrival is not hidden', async () => {
  const api = makeApi();
  const c = await loaded(api);
  const refresh = c.load(); // a third notification has arrived on the server
  const marking = c.markRead(note(1));
  take(api, 2).resolve({ unreadCount: 2 });
  await marking;
  take(api, 1).resolve({ notifications: [note(3), note(1), note(2)], unreadCount: 3, hasMore: false });
  await refresh; // dropped: it predates the mark-as-read
  assert.equal(api.calls.length, 4, 'a replacement list request was made');
  take(api, 3).resolve({ notifications: [note(3), note(1, true), note(2)], unreadCount: 2, hasMore: false });
  await tick();
  assert.deepEqual(c.getState().notifications.map((n) => n.id), [3, 1, 2]);
  assert.equal(c.getState().unreadCount, 2);
});

test('a refresh dropped by a FAILED mark-as-read is fetched again too', async () => {
  const api = makeApi();
  const c = await loaded(api);
  const refresh = c.load();
  const marking = c.markRead(note(1));
  take(api, 1).resolve({ notifications: [note(3), note(1), note(2)], unreadCount: 3, hasMore: false });
  await refresh;
  take(api, 2).reject(new Error('offline'));
  await marking;
  assert.equal(api.calls.length, 4);
  take(api, 3).resolve({ notifications: [note(3), note(1), note(2)], unreadCount: 3, hasMore: false });
  await tick();
  assert.equal(c.getState().notifications.length, 3);
  assert.equal(c.getState().actionError, 'offline');
});

test('a late mark-as-read reply cannot leave an older unread count, even after a refresh finished', async () => {
  const api = makeApi();
  const c = await loaded(api);
  const marking = c.markRead(note(1)); // server answers "1 unread", slowly
  const refresh = c.load(); // notification 3 has arrived; this completes first
  take(api, 2).resolve({ notifications: [note(3), note(1, true), note(2)], unreadCount: 2, hasMore: false });
  await refresh;
  take(api, 1).resolve({ unreadCount: 1 }); // the older count lands last
  await marking;
  assert.equal(api.calls.length, 4, 'the list is asked for again');
  take(api, 3).resolve({ notifications: [note(3), note(1, true), note(2)], unreadCount: 2, hasMore: false });
  await tick();
  assert.equal(c.getState().unreadCount, 2);
  assert.equal(c.getState().notifications.length, 3);
});
