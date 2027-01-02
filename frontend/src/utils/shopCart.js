// =============================================================================
// Shop cart (PR-21 / BR-07, FR-05)
// =============================================================================
// The cart lives in this browser only, one per player and court (CEO decision:
// docs/decisions/2026-12-31-PR-18-cart-state-model.md). It reserves no stock and
// its prices are never sent: checkout reads both on the server.
//
// Kept free of React so the rules can be tested with `node --test`.
//
// Cart shape: { lines: [{ itemId, quantity }], pending: null | { key, lines } }.
// `pending` is a checkout that was sent but not yet answered for certain. Its
// key is stored BEFORE sending, so a lost reply, a reload or a second tab sends
// the same Idempotency-Key again and can never create a second order.

const EMPTY = { lines: [], pending: null };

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
    const pendingLines = cleanLines(value?.pending?.lines);
    const pending = typeof value?.pending?.key === 'string' && pendingLines.length > 0
      ? { key: value.pending.key, lines: pendingLines }
      : null;
    return { lines, pending };
  } catch {
    return EMPTY;
  }
}

export const cartStorageKey = (playerId, courtId) => `pickleRickCart:${playerId}:${courtId}`;

/** Reads and writes one cart; falls back to memory when the browser blocks storage. */
export function createCartStore(storage, key) {
  let memory = EMPTY;
  let blocked = false;
  const store = {
    key,
    read() {
      if (blocked) return memory;
      try {
        return parseCart(storage.getItem(key));
      } catch {
        return memory;
      }
    },
    write(cart) {
      memory = cart;
      try {
        if (cart.lines.length === 0 && !cart.pending) storage.removeItem(key);
        else storage.setItem(key, JSON.stringify(cart));
        blocked = false;
      } catch {
        blocked = true;
      }
      return cart;
    },
    /**
     * The checkout to send: the unanswered one if there is one, otherwise a new
     * one for `reviewedLines`. Returns null when the stored cart is no longer
     * what the player reviewed (another tab changed or ordered it).
     */
    beginCheckout(reviewedLines, newKey) {
      const cart = store.read();
      if (cart.pending) return cart.pending;
      if (cart.lines.length === 0 || !sameLines(cart.lines, reviewedLines)) return null;
      const pending = { key: newKey(), lines: cart.lines };
      store.write({ ...cart, pending });
      return pending;
    },
    /**
     * Ends the checkout `key`. Ordered: the cart is emptied. Refused: the cart
     * is kept so it can be corrected. Ignored if another tab already ended it,
     * so a late reply cannot wipe a newer cart.
     */
    finishCheckout(key, ordered) {
      const cart = store.read();
      if (cart.pending?.key !== key) return cart;
      return store.write(ordered ? EMPTY : { lines: cart.lines, pending: null });
    },
  };
  return store;
}

export function sameLines(a, b) {
  if (a.length !== b.length) return false;
  const quantities = new Map(a.map((line) => [line.itemId, line.quantity]));
  return b.every((line) => quantities.get(line.itemId) === line.quantity);
}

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
