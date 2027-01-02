// =============================================================================
// Order controller
// =============================================================================
// BR-07 / FR-05 / NFR-02. Lists orders and lets the court's admin mark one as
// picked up or cancel it. CEO rules (docs/decisions/2026-12-31-PR-18-cart-state-model.md):
// no payment is taken or recorded, only the court admin changes an order, and
// a picked_up order is final. Checkout (PR-20) creates orders; only a placed
// order can change, to picked_up or (PR-23) cancelled, which returns its stock.

const Order = require('../models/Order');
const { loadOwnedCourtOr403 } = require('../utils/courtOwnership');

// Malformed ids are rejected here with 400; otherwise PostgreSQL raises
// "invalid input syntax for type uuid" and the client sees a 500.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_QUANTITY = 2147483647; // largest PostgreSQL INTEGER

// Returns the lines with lowercase ids, or null when the cart is invalid.
function readCart(items) {
  if (!Array.isArray(items) || items.length === 0) return null;
  const lines = [];
  for (const line of items) {
    const { itemId, quantity } = line || {};
    if (typeof itemId !== 'string' || !UUID_PATTERN.test(itemId)) return null;
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) return null;
    lines.push({ itemId: itemId.toLowerCase(), quantity });
  }
  // The same item twice is refused, not added up: it means a client bug.
  return new Set(lines.map(l => l.itemId)).size === lines.length ? lines : null;
}

const REFUSALS = {
  'no-account': [401, 'Account no longer exists'],
  'key-reused': [409, 'This Idempotency-Key was already used for a different cart'],
  'unknown-court': [404, 'Court not found'],
  'unknown-item': [404, 'Item not found'],
  'wrong-court': [400, 'Every item must belong to the selected court'],
};

/**
 * POST /api/orders  (player only)
 * Header: Idempotency-Key: <uuid>. Body: { courtId, items: [{ itemId, quantity }] }.
 * Anything else in the body (prices, player ids, totals) is ignored.
 * 201 for a new order, 200 when the same checkout is sent again.
 */
async function checkoutOrder(req, res, next) {
  try {
    const checkoutKey = req.get('Idempotency-Key');
    if (!checkoutKey || !UUID_PATTERN.test(checkoutKey)) {
      return res.status(400).json({ error: 'Idempotency-Key header must be a UUID' });
    }
    const { courtId, items } = req.body || {};
    if (typeof courtId !== 'string' || !UUID_PATTERN.test(courtId)) {
      return res.status(400).json({ error: 'courtId must be a valid UUID' });
    }
    const lines = readCart(items);
    if (!lines) {
      return res.status(400).json({ error: 'items must list distinct itemId values, each with a positive whole quantity' });
    }

    const result = await Order.checkout({
      playerId: req.user.id,
      courtId: courtId.toLowerCase(),
      checkoutKey,
      lines,
    });

    if (result.outcome === 'out-of-stock') {
      return res.status(409).json({ error: `Not enough stock of ${result.item}` });
    }
    if (REFUSALS[result.outcome]) {
      const [status, error] = REFUSALS[result.outcome];
      return res.status(status).json({ error });
    }

    res.status(result.outcome === 'created' ? 201 : 200).json({ order: result.order });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/orders/mine  (player only - role enforced in the route)
 * The player id comes only from the verified JWT (req.user.id); any id in the
 * query string or body is never read.
 */
async function listMyOrders(req, res, next) {
  try {
    const orders = await Order.findOrdersByPlayer(req.user.id);
    res.json({ orders });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/courts/:courtId/orders  (admin only, must own the court)
 */
async function listCourtOrders(req, res, next) {
  try {
    if (!UUID_PATTERN.test(req.params.courtId)) {
      return res.status(400).json({ error: 'courtId must be a valid UUID' });
    }
    const court = await loadOwnedCourtOr403(req, res); // sends 404 / 403 itself
    if (!court) return;

    const orders = await Order.findOrdersByCourt(court.id);
    res.json({ orders });
  } catch (error) {
    next(error);
  }
}

/**
 * PATCH /api/orders/:id/status  (admin only, must own the order's court)
 * Body: { "status": "picked_up" | "cancelled" }. Extra fields are ignored.
 * Check order (the approved precedence): authentication (401) and role (403)
 * run in the route; then id format 400, order exists 404, court ownership 403,
 * requested status 400, current state 409. Asking for "placed" is a real status
 * that no order can change into, so it is a refused transition: 409, not 400.
 */
async function updateOrderStatus(req, res, next) {
  try {
    const { id } = req.params;
    if (!UUID_PATTERN.test(id)) {
      return res.status(400).json({ error: 'Order id must be a valid UUID' });
    }

    const order = await Order.findOrderById(id);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    // The court comes from the stored order, never from the request body, so a
    // client cannot pick a court they own to fulfil someone else's order.
    const court = await loadOwnedCourtOr403(req, res, order.court_id);
    if (!court) return;

    const status = req.body?.status;
    if (!['placed', 'picked_up', 'cancelled'].includes(status)) {
      return res.status(400).json({ error: 'status must be "picked_up" or "cancelled"' });
    }

    // Fast, friendly refusal. It is not what guarantees correctness: the
    // conditional UPDATE below is, because the order may change between the
    // read above and the write.
    if (order.status !== 'placed' || status === 'placed') {
      return res.status(409).json({ error: `Order is already ${order.status.replace('_', ' ')}` });
    }

    const updated = await Order.settleOrder(order.id, court.id, status);
    if (!updated) {
      // PR-20: an account deletion may have removed the order since the read
      // above; answer as if the deletion had run first.
      if (!(await Order.findOrderById(order.id))) {
        return res.status(404).json({ error: 'Order not found' });
      }
      // Lost a race with another pickup or cancellation.
      return res.status(409).json({ error: 'Order is no longer placed' });
    }
    res.json({ order: updated });
  } catch (error) {
    // PR-23: the returned stock would overflow the quantity column. Everything
    // was rolled back, so the order is still placed.
    if (error.code === '22003') {
      return res.status(409).json({ error: 'The stock of this order cannot be returned; lower the item quantity first' });
    }
    next(error);
  }
}

module.exports = { checkoutOrder, listMyOrders, listCourtOrders, updateOrderStatus };
