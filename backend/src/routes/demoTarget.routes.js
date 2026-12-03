const express = require('express');
const router = express.Router();
const authenticate = require('../middleware/auth.middleware');
const demoTargetController = require('../controllers/demoTarget.controller');

router.get('/health', demoTargetController.getDemoTargetHealth);
router.get('/status', authenticate, demoTargetController.getDemoTargetStatus);
router.post('/control', authenticate, demoTargetController.controlDemoTarget);

module.exports = router;
