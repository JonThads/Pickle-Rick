// Run with: node --test frontend/src/utils/shopCart.test.js
// PR-21 (BR-07, FR-05): cart rules, exact totals and one order per checkout.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cartStorageKey, createCartStore, isCheckoutUncertain, newCheckoutKey, parseCart,
  priceCart, reconcile, setQuantity,
} from './shopCart.js';

const ball = { id: 'ball', name: 'Ball', quantity: 3, price_php: '0.10' };
const paddle = { id: 'paddle', name: 'Paddle', quantity: 1, price_php: '1250.55' };
const soldOut = { id: 'cap', name: 'Cap', quantity: 0, price_php: '99.00' };

function fakeStorage() {
  const data = new Map();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => data.set(k, v),
    removeItem: (k) => data.delete(k),
  };
}

test('each player and court has a separate cart', () => {
  const storage = fakeStorage();
  const mine = createCartStore(storage, cartStorageKey('p1', 'c1'));
  mine.write({ lines: [{ itemId: 'ball', quantity: 2 }], pending: null });
  assert.equal(createCartStore(storage, cartStorageKey('p2', 'c1')).read().lines.length, 0);
  assert.equal(createCartStore(storage, cartStorageKey('p1', 'c2')).read().lines.length, 0);
  assert.equal(createCartStore(storage, cartStorageKey('p1', 'c1')).read().lines[0].quantity, 2);
});

test('damaged or edited storage never breaks the page', () => {
  for (const raw of [null, '', '{', '[]', '5', 'null', '{"lines":{}}']) {
    assert.deepEqual(parseCart(raw), { lines: [], pending: null });
  }
  const raw = JSON.stringify({ lines: [
    { itemId: 'ball', quantity: 1 }, { itemId: 'ball', quantity: 5 }, { itemId: 'x', quantity: -1 },
    { itemId: 'y', quantity: 1.5 }, { quantity: 1 }, null,
  ], pending: { key: 7, lines: [] } });
  assert.deepEqual(parseCart(raw), { lines: [{ itemId: 'ball', quantity: 1 }], pending: null });
});

test('quantities stay between zero and the stock; out-of-stock items cannot be added', () => {
  assert.deepEqual(setQuantity([], soldOut, 1), []);
  const two = setQuantity([], ball, 2);
  assert.deepEqual(two, [{ itemId: 'ball', quantity: 2 }]);
  assert.equal(setQuantity(two, ball, 99)[0].quantity, 3);
  assert.deepEqual(setQuantity(two, ball, 0), []);
  assert.deepEqual(setQuantity(two, ball, NaN), []);
});

test('the cart follows the court: sold out, lowered and removed items are reported', () => {
  const lines = [{ itemId: 'ball', quantity: 9 }, { itemId: 'cap', quantity: 1 }, { itemId: 'gone', quantity: 1 }, { itemId: 'paddle', quantity: 1 }];
  const result = reconcile(lines, [ball, paddle, soldOut]);
  assert.deepEqual(result.lines, [{ itemId: 'ball', quantity: 3 }, { itemId: 'paddle', quantity: 1 }]);
  assert.equal(result.changes.length, 3);
  assert.deepEqual(reconcile(result.lines, [ball, paddle]).changes, []);
});

test('totals are exact to the centavo', () => {
  const { rows, total } = priceCart([{ itemId: 'ball', quantity: 3 }, { itemId: 'paddle', quantity: 1 }], [ball, paddle]);
  assert.equal(rows[0].lineTotal, '0.30');
  assert.equal(total, '1250.85');
  assert.equal(priceCart([], []).total, '0.00');
  const big = { id: 'big', quantity: 2147483647, price_php: '99999999.99' };
  assert.equal(priceCart([{ itemId: 'big', quantity: 2147483647 }], [big]).total, '214748364678525163.53');
});

test('an unanswered checkout is repeated with the same key and lines, also after a reload', () => {
  const storage = fakeStorage();
  const lines = [{ itemId: 'ball', quantity: 2 }];
  const store = createCartStore(storage, 'k');
  store.write({ lines, pending: null });
  const first = store.beginCheckout(lines, () => 'key-1');
  const afterReload = createCartStore(storage, 'k').beginCheckout([], () => 'key-2');
  assert.deepEqual(afterReload, first);
  assert.deepEqual(first, { key: 'key-1', lines });
});

test('a cart changed in another tab is not ordered', () => {
  const store = createCartStore(fakeStorage(), 'k');
  store.write({ lines: [{ itemId: 'ball', quantity: 1 }], pending: null });
  assert.equal(store.beginCheckout([{ itemId: 'ball', quantity: 2 }], () => 'x'), null);
  store.write({ lines: [], pending: null });
  assert.equal(store.beginCheckout([], () => 'x'), null);
  assert.equal(store.read().pending, null);
});

test('finishing empties the cart, a refusal keeps it, and a late reply cannot touch a newer cart', () => {
  const store = createCartStore(fakeStorage(), 'k');
  const lines = [{ itemId: 'ball', quantity: 1 }];
  store.write({ lines, pending: null });
  store.beginCheckout(lines, () => 'a');
  assert.deepEqual(store.finishCheckout('a', false), { lines, pending: null });
  store.beginCheckout(lines, () => 'b');
  assert.deepEqual(store.finishCheckout('b', true), { lines: [], pending: null });
  store.write({ lines, pending: null });
  assert.deepEqual(store.finishCheckout('b', true).lines, lines);
});

test('blocked storage still gives a working cart for this page', () => {
  const blocked = { getItem: () => null, setItem() { throw new Error('quota'); }, removeItem() {} };
  const store = createCartStore(blocked, 'k');
  const lines = [{ itemId: 'ball', quantity: 1 }];
  store.write({ lines, pending: null });
  assert.equal(store.beginCheckout(lines, () => 'a').key, 'a');
  assert.equal(store.read().pending.key, 'a');
});

test('only 400, 404 and 409 prove that no order was created', () => {
  for (const status of [400, 404, 409]) assert.equal(isCheckoutUncertain({ status }), false);
  for (const status of [401, 403, 500, 503, undefined]) assert.equal(isCheckoutUncertain({ status }), true);
  assert.equal(isCheckoutUncertain(new TypeError('Failed to fetch')), true);
});

test('checkout keys are UUIDs with and without crypto.randomUUID', () => {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  assert.match(newCheckoutKey(), uuid);
  assert.match(newCheckoutKey({ getRandomValues: (a) => globalThis.crypto.getRandomValues(a) }), uuid);
});
