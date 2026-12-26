// =============================================================================
// Health routes (PR-83)
// =============================================================================
// Unauthenticated and unversioned on purpose: deployment platforms and
// monitors call these without credentials.

const express = require('express');
const healthController = require('../controllers/healthController');

const router = express.Router();

router.get('/health', healthController.live);
router.get('/ready', healthController.ready);

module.exports = router;
