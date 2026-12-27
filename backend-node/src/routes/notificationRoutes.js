const express = require('express');
const notificationController = require('../controllers/notificationController');
const { requireAuth } = require('../middleware/authMiddleware');

const router = express.Router();

// PR-33 / FR-13: every route needs a login; ownership is enforced in the model
// by always filtering on the verified req.user.id.
router.get('/', requireAuth, notificationController.listMyNotifications);
router.patch('/read-all', requireAuth, notificationController.markAllNotificationsRead);
router.patch('/:id/read', requireAuth, notificationController.markNotificationRead);

module.exports = router;
