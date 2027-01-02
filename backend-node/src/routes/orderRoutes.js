const express = require('express');
const orderController = require('../controllers/orderController');
const { requireAuth, requireRole } = require('../middleware/authMiddleware');

// Mounted at /api in app.js because the three paths live under two prefixes
// (/api/orders and /api/courts/:courtId/orders). Auth and role run per route,
// so requests to other /api paths are never touched by this router.
const router = express.Router();

// PR-20: checkout - a player turns their cart into an order.
router.post('/orders', requireAuth, requireRole('player'), orderController.checkoutOrder);

// A body that is not valid JSON fails in the global parser, before the route
// above runs. This keeps the promised order: 401, then 403, then 400.
// app.js mounts this itself: Express skips a whole router once an error is
// pending, so an error handler inside it would never run.
function checkoutParseError(parseError, req, res, next) {
  if (req.method !== 'POST' || req.path !== '/') return next(parseError);
  return requireAuth(req, res, (authError) => {
    if (authError) return next(authError);
    return requireRole('player')(req, res, () => next(parseError));
  });
}

// BR-07 / FR-05: a player's own order history.
router.get('/orders/mine', requireAuth, requireRole('player'), orderController.listMyOrders);

// An admin sees the orders of a court they own (ownership checked in controller).
router.get('/courts/:courtId/orders', requireAuth, requireRole('admin'), orderController.listCourtOrders);

// The court's admin marks an order picked up or cancels it (PR-23).
router.patch('/orders/:id/status', requireAuth, requireRole('admin'), orderController.updateOrderStatus);

module.exports = router;
module.exports.checkoutParseError = checkoutParseError;
