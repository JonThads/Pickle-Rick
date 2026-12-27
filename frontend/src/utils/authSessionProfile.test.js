// PR-33 / FR-13: a profile save that races an account switch (Argus review).
//   node --test frontend/src/utils/authSessionProfile.test.js
// updateUser(forToken, user) must apply a profile response only while the
// session that sent the request is still the active one.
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
  return { store, calls, view, session };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
const userA = { id: 'a' };
const userB = { id: 'b' };

test('a profile response for A is refused after another tab switched to B', async () => {
  const { session, view, store, calls } = setup('tok-A');
  session.start();
  calls[0].resolve({ user: userA });
  await tick();
  // A's tab starts saving (token captured: tok-A); another tab logs in as B.
  store.set(KEY, 'tok-B');
  session.sync();
  calls[1].resolve({ user: userB });
  await tick();
  // A's save finishes late.
  assert.equal(session.updateUser('tok-A', { id: 'a', full_name: 'Changed' }), false);
  assert.equal(view.user.id, 'b', 'B stays displayed');
  assert.equal(view.token, 'tok-B');
  // Repeating the stale update changes nothing either.
  assert.equal(session.updateUser('tok-A', { id: 'a' }), false);
  assert.equal(view.user.id, 'b');
});

test('a stale profile response arriving while B is still being identified is refused', async () => {
  const { session, view, store, calls } = setup('tok-A');
  session.start();
  calls[0].resolve({ user: userA });
  await tick();
  store.set(KEY, 'tok-B');
  session.sync(); // me(tok-B) still pending
  assert.equal(session.updateUser('tok-A', { id: 'a' }), false);
  assert.equal(view.user, null, 'A is never shown while B loads');
  calls[1].resolve({ user: userB });
  await tick();
  assert.equal(view.user.id, 'b');
});

test('a profile response is applied while its own session is active, repeatedly', async () => {
  const { session, view, calls } = setup('tok-A');
  session.start();
  calls[0].resolve({ user: userA });
  await tick();
  assert.equal(session.updateUser('tok-A', { id: 'a', full_name: 'One' }), true);
  assert.equal(view.user.full_name, 'One');
  assert.equal(session.updateUser('tok-A', { id: 'a', full_name: 'Two' }), true);
  assert.equal(view.user.full_name, 'Two');
});

test('refused after logout, after login as someone else, and without a token', () => {
  const { session, view } = setup(null);
  session.start();
  session.login(userA, 'tok-A');
  session.logout();
  assert.equal(session.updateUser('tok-A', userA), false);
  assert.equal(view.user, null);
  session.login(userB, 'tok-B');
  assert.equal(session.updateUser('tok-A', userA), false);
  assert.equal(session.updateUser(null, userA), false);
  assert.equal(view.user.id, 'b');
});

test('a disposed session refuses profile updates', () => {
  const { session, view } = setup(null);
  session.login(userA, 'tok-A');
  session.dispose();
  assert.equal(session.updateUser('tok-A', { id: 'x' }), false);
  assert.equal(view.user.id, 'a');
});
