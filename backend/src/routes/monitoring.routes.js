const express = require('express');
const router = express.Router();
const authenticate = require('../middleware/auth.middleware');
const monitoringController = require('../controllers/monitoring.controller');

// External cron endpoint authenticated with MONITORING_CRON_SECRET
router.post('/run', monitoringController.runScheduledChecks);

// Owner-scoped operator routes (JWT required)
router.get('/overview', authenticate, monitoringController.getMonitoringOverview);
router.get('/incidents', authenticate, monitoringController.listMonitoringIncidents);
router.get('/incidents/:id', authenticate, monitoringController.getMonitoringIncidentById);
router.patch('/incidents/:id', authenticate, monitoringController.updateMonitoringIncidentStatus);
router.post('/incidents/:id/analyze', authenticate, monitoringController.triggerMonitoringIncidentAnalysis);
router.get('/incidents/:id/analysis', authenticate, monitoringController.getMonitoringIncidentAnalysis);

module.exports = router;
