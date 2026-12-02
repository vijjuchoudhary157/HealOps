const express = require('express');
const { getHealth, getReady, getSystemStatus } = require('../controllers/sys.controller');
const { getMetrics } = require('../middleware/metrics.middleware');
const authenticate = require('../middleware/auth.middleware');
const { isCloudDeployment } = require('../config/security');

const router = express.Router();

const conditionalCloudAuth = (req, res, next) => {
  if (isCloudDeployment()) {
    return authenticate(req, res, next);
  }
  return next();
};

router.get('/health', getHealth);
router.get('/ready', getReady);
router.get('/status', getSystemStatus);
router.get('/metrics', conditionalCloudAuth, getMetrics);

module.exports = router;
