const express = require('express');
const courtController = require('../controllers/courtController');
const { requireAuth, requireRole } = require('../middleware/authMiddleware');

const router = express.Router();

// PR-136: players may browse any city; the profile location is only the default.
router.get('/', requireAuth, courtController.listCourtsByLocation);

// PR-136: city list for the picker, built from existing court locations.
router.get('/locations', requireAuth, courtController.listLocations);

// Any logged-in role - powers the Player dashboard's calendar/slot picker.
router.get('/:courtId/availability', requireAuth, courtController.getAvailability);

// Admin-only routes.
router.get('/mine', requireAuth, requireRole('admin'), courtController.listMyCourts);
router.post('/', requireAuth, requireRole('admin'), courtController.createCourt);

module.exports = router;