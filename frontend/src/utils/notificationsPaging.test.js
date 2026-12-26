// PR-33 / FR-13: a first-page refresh racing "Load older notifications" (QA review).
//   node --test frontend/src/utils/notificationsPaging.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNotificationsController } from './notificationsController.js';

const note = (id, is_read = false) => ({ id, message: `m${id}`, is_read, created_at: '2026-12-26T00:00:00Z' });

function makeApi() {
  const calls = [];
  const pending = (name, args) =>
    new Promise((resolve, reject) => calls.push({ name, args, resolve, reject }));
  return {
    calls,
    listNotifications: (...args) => pending('list', args),
    markNotificationRead: (...args) => pending('read', args),
    markAllNotificationsRead: (...args) => pending('readAll', args),
  };
}
const ids = (c) => c.getState().notifications.map((n) => n.id);

test('QA scenario: older page requested during a refresh is refused; unread 2 stays reachable', async () => {
  const api = makeApi();
  const c = createNotificationsController(api, 'tok-A');
  const first = c.load();
  api.calls[0].resolve({ notifications: [note(3, true), note(2)], unreadCount: 1, hasMore: true });
  await first;
  const refresh = c.load(); // panel reopened; notification 4 has arrived
  assert.equal(c.getState().refreshing, true);
  await c.loadMore(); // clicked before the refresh answered
  assert.equal(api.calls.length, 2, 'no older-page request was sent');
  api.calls[1].resolve({ notifications: [note(4), note(3, true)], unreadCount: 2, hasMore: true });
  await refresh;
  assert.equal(c.getState().refreshing, false);
  // Paging continues from the refreshed list: cursor 3, so 2 is not skipped.
  const more = c.loadMore();
  assert.deepEqual(api.calls[2].args, [3, 'tok-A']);
  api.calls[2].resolve({ notifications: [note(2), note(1)], unreadCount: 2, hasMore: false });
  await more;
  assert.deepEqual(ids(c), [4, 3, 2, 1]);
  assert.equal(c.getState().unreadCount, 2);
});

test('an older page already in flight when a refresh starts is dropped; a retry works', async () => {
  const api = makeApi();
  const c = createNotificationsController(api, 'tok-A');
  const first = c.load();
  api.calls[0].resolve({ notifications: [note(3), note(2)], unreadCount: 2, hasMore: true });
  await first;
  const more = c.loadMore(); // cursor 2, in flight
  const refresh = c.load();
  api.calls[2].resolve({ notifications: [note(4), note(3)], unreadCount: 3, hasMore: true });
  await refresh;
  api.calls[1].resolve({ notifications: [note(1)], unreadCount: 1, hasMore: false }); // stale
  await more;
  const s = c.getState();
  assert.deepEqual(ids(c), [4, 3], 'stale page not appended');
  assert.equal(s.loadingMore, false);
  assert.equal(s.hasMore, true);
  assert.equal(s.unreadCount, 3, 'stale page does not change the count');
  // Retry from the refreshed cursor.
  const retry = c.loadMore();
  assert.deepEqual(api.calls[3].args, [3, 'tok-A']);
  api.calls[3].resolve({ notifications: [note(2), note(1)], unreadCount: 3, hasMore: false });
  await retry;
  assert.deepEqual(ids(c), [4, 3, 2, 1]);
});

test('a failed refresh clears the refreshing flag so paging works again; repeats are safe', async () => {
  const api = makeApi();
  const c = createNotificationsController(api, 'tok-A');
  const first = c.load();
  api.calls[0].resolve({ notifications: [note(2)], unreadCount: 1, hasMore: true });
  await first;
  for (let i = 0; i < 2; i++) {
    const refresh = c.load();
    api.calls[api.calls.length - 1].reject(new Error('offline'));
    await refresh;
    assert.equal(c.getState().refreshing, false);
    assert.equal(c.getState().refreshError, 'offline');
  }
  const more = c.loadMore();
  assert.equal(api.calls.length, 4);
  api.calls[3].resolve({ notifications: [note(1)], unreadCount: 1, hasMore: false });
  await more;
  assert.deepEqual(ids(c), [2, 1]);
});

test('two overlapping refreshes keep refreshing until both have answered', async () => {
  const api = makeApi();
  const c = createNotificationsController(api, 'tok-A');
  const first = c.load();
  api.calls[0].resolve({ notifications: [note(2)], unreadCount: 1, hasMore: true });
  await first;
  const r1 = c.load();
  const r2 = c.load();
  api.calls[1].resolve({ notifications: [note(2)], unreadCount: 1, hasMore: true }); // superseded
  await r1;
  assert.equal(c.getState().refreshing, true);
  await c.loadMore();
  assert.equal(api.calls.length, 3, 'still refused while the second refresh runs');
  api.calls[2].resolve({ notifications: [note(3), note(2)], unreadCount: 2, hasMore: true });
  await r2;
  assert.equal(c.getState().refreshing, false);
});
