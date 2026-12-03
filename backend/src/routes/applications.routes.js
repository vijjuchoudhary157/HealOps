const express = require('express');
const router = express.Router();
const authenticate = require('../middleware/auth.middleware');
const applicationsController = require('../controllers/applications.controller');

router.use(authenticate);

router.get('/', applicationsController.listApplications);
router.post('/', applicationsController.createApplication);
router.get('/:id', applicationsController.getApplicationById);
router.patch('/:id', applicationsController.updateApplication);
router.delete('/:id', applicationsController.deleteApplication);

router.post('/:id/verify', applicationsController.verifyApplicationOwnership);
router.post('/:id/pause', applicationsController.pauseApplication);
router.post('/:id/resume', applicationsController.resumeApplication);
router.post('/:id/check', applicationsController.checkApplicationNow);
router.get('/:id/checks', applicationsController.getApplicationChecks);

module.exports = router;
