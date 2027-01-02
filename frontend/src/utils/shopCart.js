// =============================================================================
// Shop cart (PR-21 / BR-07, FR-05)
// =============================================================================
// The cart lives in this browser only, one per player and court (CEO decision:
// docs/decisions/2026-12-31-PR-18-cart-state-model.md). It reserves no stock and
// its prices are never sent: checkout reads both on the server.
//
// Kept free of React so the rules can be tested with `node --test`.
//
// Cart shape: { key, lines: [{ itemId, quantity }], pending }.
//   key      The Idempotency-Key this exact cart is ordered with. It is created
//            and saved together with the lines, never at checkout, so two tabs, a
//            reload or a retry can only send the SAME key and the server creates
//            one order. Any change to the lines makes a new key.
//   pending  True from just before the checkout is sent until its result is
//            certain. Until then the cart is locked.

const EMPTY = { key: null, lines: [], pending: false };

function cleanLines(lines) {
  if (!Array.isArray(lines)) return [];
  const seen = new Set();
  return lines.filter((line) => {
    const ok = typeof line?.itemId === 'string' && Number.isInteger(line.quantity) && line.quantity > 0
      && !seen.has(line.itemId);
    if (ok) seen.add(line.itemId);
    return ok;
  }).map(({ itemId, quantity }) => ({ itemId, quantity }));
}

// localStorage can be edited or hold an older format, so nothing is trusted.
export function parseCart(raw) {
  try {
    const value = JSON.parse(raw);
    const lines = cleanLines(value?.lines);
    if (lines.length === 0 || typeof value.key !== 'string' || !value.key) return EMPTY;
    return { key: value.key, lines, pending: value.pending === true };
  } catch {
    return EMPTY;
  }
}

export const cartStorageKey = (playerId, courtId) => `pickleRickCart:${playerId}:${courtId}`;

/** Reads and writes one cart. `newKey` is replaceable for tests. */
export function createCartStore(storage, storageKey, newKey = newCheckoutKey) {
  // { cart, base } while the browser refuses to save. Such a cart is shown but
  // cannot be ordered. `base` is what storage held when it was last in step with
  // this tab: if that changes, another tab saved a newer cart and ours is dropped.
  let unsaved = null;

  function readRaw() {
    try {
      return storage.getItem(storageKey);
    } catch {
      return null;
    }
  }

  function write(cart) {
    const base = unsaved ? unsaved.base : readRaw();
    try {
      if (cart.lines.length === 0) storage.removeItem(storageKey);
      else storage.setItem(storageKey, JSON.stringify(cart));
      unsaved = null;
    } catch {
      unsaved = { cart, base };
    }
    return cart;
  }

  const store = {
    storageKey,
    read() {
      const raw = readRaw();
      if (unsaved && unsaved.base === raw) return unsaved.cart;
      unsaved = null;
      return parseCart(raw);
    },
    /** Replaces the lines. A different cart is a different order, so it gets a new key. */
    edit(lines) {
      return write(lines.length === 0 ? EMPTY : { key: newKey(), lines, pending: false });
    },
    /**
     * Locks the cart the player is looking at (`shownKey`) for sending.
     * Returns { cart }, or { problem }:
     *   'changed'    the stored cart is another one now (edited, ordered or
     *                discarded in another tab), so it was never confirmed;
     *   'not-saved'  the browser did not save it. After a lost reply and a reload
     *                the key would be gone, so nothing may be sent.
     */
    beginCheckout(shownKey) {
      const cart = store.read();
      if (!cart.key || cart.key !== shownKey) return { problem: 'changed' };
      if (cart.pending && !unsaved) return { cart }; // a retry: already saved as sent
      const before = unsaved;
      const locked = write({ ...cart, pending: true });
      if (!unsaved) return { cart: locked };
      unsaved = before; // nothing was sent, so the cart must not look sent
      return { problem: 'not-saved' };
    },
    /**
     * Ends the checkout of cart `key`. Ordered: the cart is emptied. Refused: it
     * is unlocked so it can be corrected. Ignored if the stored cart is another
     * one, so a late reply cannot wipe a newer cart.
     */
    finishCheckout(key, ordered) {
      const cart = store.read();
      if (cart.key !== key) return cart;
      return write(ordered ? EMPTY : { ...cart, pending: false });
    },
  };
  return store;
}

/**
 * Items the shop can sell. Prices are checked when an item is saved, but one
 * stored before that check must not break the page for every player.
 */
export const sellableItems = (items) => items.filter((item) => /^\d+(\.\d+)?$/.test(String(item.price_php)));

/** A photo this app serves itself, or null: outside addresses could track players. */
export const ownPhoto = (url) => (/^\/uploads\/[\w-][\w.-]*$/.test(url ?? '') ? url : null);

export const quantityOf = (lines, itemId) => lines.find((line) => line.itemId === itemId)?.quantity ?? 0;

/** Sets one item's quantity, kept between 0 (removed) and the stock shown. */
export function setQuantity(lines, item, quantity) {
  const wanted = Math.max(0, Math.min(Math.trunc(quantity) || 0, item.quantity));
  if (wanted === 0) return lines.filter((line) => line.itemId !== item.id);
  if (quantityOf(lines, item.id) === 0) return [...lines, { itemId: item.id, quantity: wanted }];
  return lines.map((line) => (line.itemId === item.id ? { ...line, quantity: wanted } : line));
}

/** Fits the cart to the court's current items; `changes` tells the player what moved. */
export function reconcile(lines, items) {
  const byId = new Map(items.map((item) => [item.id, item]));
  const changes = [];
  const kept = [];
  for (const line of lines) {
    const item = byId.get(line.itemId);
    if (!item) {
      changes.push('An item in your cart is no longer sold here and was removed.');
    } else if (item.quantity < 1) {
      changes.push(`${item.name} is out of stock and was removed.`);
    } else if (item.quantity < line.quantity) {
      changes.push(`Only ${item.quantity} of ${item.name} left, so your cart was lowered to ${item.quantity}.`);
      kept.push({ ...line, quantity: item.quantity });
    } else {
      kept.push(line);
    }
  }
  return { lines: kept, changes };
}

// Money is added in whole centavos with BigInt: 0.1 + 0.2 in floating point is
// not 0.3, and this total must equal the one PostgreSQL computes at checkout.
const toCentavos = (php) => BigInt(Number(php).toFixed(2).replace('.', ''));

export function formatCentavos(centavos) {
  const digits = String(centavos).padStart(3, '0');
  return `${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

/** Cart lines with their item and line total, plus the cart total (PHP strings). */
export function priceCart(lines, items) {
  const byId = new Map(items.map((item) => [item.id, item]));
  let total = 0n;
  const rows = [];
  for (const line of lines) {
    const item = byId.get(line.itemId);
    if (!item) continue;
    const lineTotal = toCentavos(item.price_php) * BigInt(line.quantity);
    total += lineTotal;
    rows.push({ ...line, item, lineTotal: formatCentavos(lineTotal) });
  }
  return { rows, total: formatCentavos(total) };
}

/**
 * Could the server have created the order even though checkout failed here? Only
 * 400, 404 and 409 prove it did not: checkout answers a repeated key before it
 * looks at stock. A lost reply, a 5xx, or a 401 on a retry prove nothing.
 */
export function isCheckoutUncertain(err) {
  return ![400, 404, 409].includes(err?.status);
}

/** A UUID for Idempotency-Key. crypto.randomUUID is missing on plain http pages. */
export function newCheckoutKey(crypto = globalThis.crypto) {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC variant
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
