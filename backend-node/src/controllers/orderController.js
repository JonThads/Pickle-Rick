// =============================================================================
// Order controller
// =============================================================================
// BR-07 / FR-05 / NFR-02. Lists orders and lets the court's admin mark one as
// picked up. CEO rules (docs/decisions/2026-12-31-PR-18-cart-state-model.md):
// no payment is taken or recorded, only the court admin changes an order, and
// a picked_up order is final. Checkout is PR-20 and cancellation PR-23, so the
// only transition here is placed -> picked_up.

const Order = require('../models/Order');
const { loadOwnedCourtOr403 } = require('../utils/courtOwnership');

// Malformed ids are rejected here with 400; otherwise PostgreSQL raises
// "invalid input syntax for type uuid" and the client sees a 500.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
 * Body: { "status": "picked_up" }. Extra fields are ignored.
 * Check order (the approved precedence): authentication (401) and role (403)
 * run in the route; then id format 400, order exists 404, court ownership 403,
 * requested status 400, current state 409.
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

    if (req.body?.status !== 'picked_up') {
      return res.status(400).json({ error: 'status must be "picked_up"' });
    }

    // Fast, friendly refusal. It is not what guarantees correctness: the
    // conditional UPDATE below is, because the order may change between the
    // read above and the write.
    if (order.status !== 'placed') {
      return res.status(409).json({ error: `Order is ${order.status} and cannot be picked up` });
    }

    const updated = await Order.markPickedUp(order.id, court.id);
    if (!updated) {
      // Lost a race with another pickup (or a later cancellation).
      return res.status(409).json({ error: 'Order is no longer placed' });
    }
    res.json({ order: updated });
  } catch (error) {
    next(error);
  }
}

module.exports = { listMyOrders, listCourtOrders, updateOrderStatus };
