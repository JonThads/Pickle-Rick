// PR-33 / FR-13: regression tests for the auth session tracker.
//   node --test frontend/src/utils/authSession.test.js
// They resolve api.me() by hand in deliberately reordered sequences: the first
// load racing a cross-tab account switch, success and failure, plus repeats.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAuthSession } from './authSession.js';

const KEY = 'pickleRickToken';

function setup(initialToken) {
  const store = new Map(initialToken ? [[KEY, initialToken]] : []);
  const storage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k),
  };
  const calls = [];
  const api = { me: (token) => new Promise((resolve, reject) => calls.push({ token, resolve, reject })) };
  const view = { user: null, token: initialToken ?? null, loading: true };
  const session = createAuthSession({ api, storage, key: KEY, apply: (p) => Object.assign(view, p) });
  return { store, storage, calls, view, session };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
const userA = { id: 'a' };
const userB = { id: 'b' };

test('no stored token: not loading, nobody logged in', () => {
  const { session, view, calls } = setup(null);
  session.start();
  assert.deepEqual(view, { user: null, token: null, loading: false });
  assert.equal(calls.length, 0);
});

test('delayed initial SUCCESS for A cannot overwrite B after another tab switched account', async () => {
  const { session, view, store, calls } = setup('tok-A');
  session.start(); // me(tok-A) pending
  store.set(KEY, 'tok-B'); // another tab logs in as B
  session.sync(); // me(tok-B) pending
  calls[1].resolve({ user: userB });
  await tick();
  calls[0].resolve({ user: userA }); // A's answer arrives LAST
  await tick();
  assert.equal(view.user.id, 'b', 'displayed user is B');
  assert.equal(view.token, 'tok-B', 'displayed user and token agree');
  assert.equal(view.loading, false);
});

test('A\'s answer arriving BEFORE B\'s is also discarded', async () => {
  const { session, view, store, calls } = setup('tok-A');
  session.start();
  store.set(KEY, 'tok-B');
  session.sync();
  calls[0].resolve({ user: userA });
  await tick();
  assert.equal(view.user, null, 'still waiting for B; A is never shown');
  assert.equal(view.loading, true);
  calls[1].resolve({ user: userB });
  await tick();
  assert.equal(view.user.id, 'b');
});

test('delayed initial FAILURE for A does not remove B\'s newer token or session', async () => {
  const { session, view, store, calls } = setup('tok-A');
  session.start();
  store.set(KEY, 'tok-B');
  session.sync();
  calls[1].resolve({ user: userB });
  await tick();
  calls[0].reject(new Error('expired')); // A's 401 arrives late
  await tick();
  assert.equal(store.get(KEY), 'tok-B', 'B\'s token survives');
  assert.equal(view.user.id, 'b');
  assert.equal(view.token, 'tok-B');
});

test('a genuine failure of the current token clears it, and a repeat start is clean', async () => {
  const { session, view, store, calls } = setup('tok-A');
  session.start();
  calls[0].reject(new Error('expired'));
  await tick();
  assert.equal(store.has(KEY), false);
  assert.deepEqual(view, { user: null, token: null, loading: false });
  session.start(); // repeated use with nothing stored
  assert.equal(calls.length, 1, 'no further request');
  assert.equal(view.loading, false);
});

test('login during a pending initial lookup wins; the late answer and late failure are ignored', async () => {
  const { session, view, store, calls } = setup('tok-A');
  session.start();
  session.login(userB, 'tok-B');
  calls[0].reject(new Error('expired'));
  await tick();
  assert.equal(store.get(KEY), 'tok-B');
  assert.equal(view.user.id, 'b');
  assert.equal(view.token, 'tok-B');
  calls[0].resolve({ user: userA }); // no effect once settled, but prove nothing leaks
  await tick();
  assert.equal(view.user.id, 'b');
});

test('logout during a pending lookup stays logged out', async () => {
  const { session, view, store, calls } = setup('tok-A');
  session.start();
  session.logout();
  calls[0].resolve({ user: userA });
  await tick();
  assert.equal(view.user, null);
  assert.equal(view.token, null);
  assert.equal(store.has(KEY), false);
  session.logout(); // repeating is harmless
  assert.equal(view.user, null);
});

test('a cleared storage event logs out and drops a pending lookup', async () => {
  const { session, view, store, calls } = setup('tok-A');
  session.start();
  store.delete(KEY);
  session.sync();
  calls[0].resolve({ user: userA });
  await tick();
  assert.deepEqual(view, { user: null, token: null, loading: false });
});

test('a disposed session applies nothing', async () => {
  const { session, view, calls } = setup('tok-A');
  session.start();
  session.dispose();
  calls[0].resolve({ user: userA });
  await tick();
  assert.equal(view.user, null);
});

test('finishing a deletion for A does not log out B, who signed in from another tab', () => {
  const { session, store } = setup('tok-A');
  session.start();
  store.set(KEY, 'tok-B'); // the storage event may not have arrived yet
  let left = false;
  assert.equal(session.logoutIf('tok-A', () => { left = true; }), false);
  assert.equal(store.get(KEY), 'tok-B');
  assert.equal(left, false);
});

test('finishing a deletion for the current session leaves the page, then logs out', () => {
  const { session, store, view } = setup('tok-A');
  session.start();
  let tokenWhenLeaving;
  assert.equal(session.logoutIf('tok-A', () => { tokenWhenLeaving = store.get(KEY); }), true);
  assert.equal(tokenWhenLeaving, 'tok-A');
  assert.equal(store.has(KEY), false);
  assert.equal(view.token, null);
});
