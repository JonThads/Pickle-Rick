// Run with: node --test frontend/src/utils/shopCart.test.js
// PR-21 (BR-07, FR-05): cart rules, exact totals and one order per checkout.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cartStorageKey, createCartStore, isCheckoutUncertain, newCheckoutKey, parseCart,
  ownPhoto, priceCart, reconcile, sellableItems, setQuantity,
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

const keys = () => { let n = 0; return () => `key-${++n}`; };

test('each player and court has a separate cart', () => {
  const storage = fakeStorage();
  createCartStore(storage, cartStorageKey('p1', 'c1')).edit([{ itemId: 'ball', quantity: 2 }]);
  assert.equal(createCartStore(storage, cartStorageKey('p2', 'c1')).read().lines.length, 0);
  assert.equal(createCartStore(storage, cartStorageKey('p1', 'c2')).read().lines.length, 0);
  assert.equal(createCartStore(storage, cartStorageKey('p1', 'c1')).read().lines[0].quantity, 2);
});

test('damaged or edited storage never breaks the page', () => {
  const empty = { key: null, lines: [], pending: false };
  for (const raw of [null, '', '{', '[]', '5', 'null', '{"lines":{}}', '{"lines":[{"itemId":"ball","quantity":1}]}']) {
    assert.deepEqual(parseCart(raw), empty);
  }
  const raw = JSON.stringify({ key: 'k', lines: [
    { itemId: 'ball', quantity: 1 }, { itemId: 'ball', quantity: 5 }, { itemId: 'x', quantity: -1 },
    { itemId: 'y', quantity: 1.5 }, { quantity: 1 }, null,
  ], pending: 'yes' });
  assert.deepEqual(parseCart(raw), { key: 'k', lines: [{ itemId: 'ball', quantity: 1 }], pending: false });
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

const one = [{ itemId: 'ball', quantity: 1 }];
const two = [{ itemId: 'ball', quantity: 2 }];

test('an unanswered checkout is repeated with the same key and lines, also after a reload', () => {
  const storage = fakeStorage();
  const store = createCartStore(storage, 'k', keys());
  const { key } = store.edit(two);
  const first = store.beginCheckout(key);
  const reloaded = createCartStore(storage, 'k', keys());
  assert.deepEqual(reloaded.read(), { key, lines: two, pending: true });
  assert.deepEqual(reloaded.beginCheckout(key), first);
});

test('two tabs ordering the same cart at the same moment send one key (ARG-01, F1)', () => {
  // Both tabs read the cart before either one writes: the worst interleaving.
  const storage = fakeStorage();
  const { key } = createCartStore(storage, 'k').edit(one);
  const sent = [];
  let nested = false;
  const interleaved = { ...storage, setItem(k, v) {
    if (!nested) { nested = true; sent.push(createCartStore(storage, 'k').beginCheckout(key).cart.key); }
    storage.setItem(k, v);
  } };
  sent.push(createCartStore(interleaved, 'k').beginCheckout(key).cart.key);
  assert.deepEqual(sent, [key, key]);
});

test('a cart that could not be saved is never sent (ARG-02, F2)', () => {
  const storage = fakeStorage();
  const { key } = createCartStore(storage, 'k').edit(one);
  const full = { ...storage, setItem() { throw new Error('quota'); } };
  const store = createCartStore(full, 'k');
  assert.deepEqual(store.beginCheckout(key), { problem: 'not-saved' });
  assert.deepEqual(store.read(), { key, lines: one, pending: false }, 'not shown as sent (QA-02)');
  const edited = store.edit(two);
  assert.deepEqual(store.read().lines, two, 'still shown');
  assert.deepEqual(store.beginCheckout(edited.key), { problem: 'not-saved' });
  assert.deepEqual(store.read(), { ...edited, pending: false });
  assert.equal(createCartStore(storage, 'k').read().key, key, 'after a reload the saved cart keeps its key');
});

test('an unsaved cart never overwrites what another tab saved meanwhile (M1)', () => {
  const storage = fakeStorage();
  let full = false;
  const flaky = { ...storage, setItem(k, v) { if (full) throw new Error('quota'); storage.setItem(k, v); } };
  const a = createCartStore(flaky, 'k');
  a.edit(one);
  full = true;
  const mine = a.edit(two); // shown in tab A only
  a.edit(two);
  assert.deepEqual(a.read().lines, two);
  full = false;
  const b = createCartStore(storage, 'k');
  const theirs = b.edit([{ itemId: 'paddle', quantity: 1 }]);
  b.beginCheckout(theirs.key);
  assert.deepEqual(a.beginCheckout(mine.key), { problem: 'changed' });
  assert.deepEqual(a.read(), { ...theirs, pending: true });
  assert.deepEqual(b.read(), { ...theirs, pending: true }, 'the sent cart and its key survive');
});

test('an unusable stored price hides the item instead of breaking the shop (ARG-01)', () => {
  const bad = ['NaN', '-0.01', null, 'x', 'Infinity'].map((price_php, i) => ({ id: `bad${i}`, name: 'Bad', quantity: 1, price_php }));
  const shown = sellableItems([ball, ...bad, { ...ball, id: 'free', price_php: '0.00' }]);
  assert.deepEqual(shown.map((i) => i.id), ['ball', 'free']);
  const fitted = reconcile([{ itemId: 'bad0', quantity: 1 }], shown);
  assert.equal(fitted.changes.length, 1);
  assert.equal(priceCart(fitted.lines, shown).total, '0.00');
});

test('only photos served by this app are loaded (ARG-02)', () => {
  assert.equal(ownPhoto('/uploads/ball-1.png'), '/uploads/ball-1.png');
  for (const url of ['https://x.example/a.png', '//x.example/a.png', '/uploads/../a.png', '/uploads//x', 'data:image/png,1', '', null, undefined]) {
    assert.equal(ownPhoto(url), null);
  }
});

test('a retry needs no new save: the cart is already stored as sent', () => {
  const storage = fakeStorage();
  const first = createCartStore(storage, 'k');
  const { key } = first.edit(one);
  first.beginCheckout(key);
  const full = { ...storage, setItem() { throw new Error('quota'); } };
  assert.equal(createCartStore(full, 'k').beginCheckout(key).cart.key, key);
});

test('a cart changed, ordered or discarded in another tab is not sent (F3)', () => {
  const store = createCartStore(fakeStorage(), 'k', keys());
  const shown = store.edit(one);
  store.beginCheckout(shown.key);
  store.edit(one); // "Start over" in another tab: same lines, new key
  assert.deepEqual(store.beginCheckout(shown.key), { problem: 'changed' });
  store.edit([]);
  assert.deepEqual(store.beginCheckout(shown.key), { problem: 'changed' });
  assert.deepEqual(store.beginCheckout(null), { problem: 'changed' });
});

test('finishing empties the cart, a refusal keeps it, and a late reply cannot touch a newer cart', () => {
  const store = createCartStore(fakeStorage(), 'k', keys());
  const { key } = store.edit(one);
  store.beginCheckout(key);
  assert.deepEqual(store.finishCheckout(key, false), { key, lines: one, pending: false });
  store.beginCheckout(key);
  assert.deepEqual(store.finishCheckout(key, true).lines, []);
  const newer = store.edit(one);
  assert.deepEqual(store.finishCheckout(key, true), newer);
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
