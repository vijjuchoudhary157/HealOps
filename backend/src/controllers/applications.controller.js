const crypto = require('crypto');
const { pool } = require('../db');
const ssrfGuard = require('../services/ssrfGuard.service');
const httpMonitor = require('../services/httpMonitor.service');
const monitoringEngine = require('../services/monitoringEngine.service');

function parsePositiveId(raw) {
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) return null;
  return num;
}

function normalizeIntervalMinutes(rawValue, isDemoMode, targetUrl) {
  const val = rawValue === undefined || rawValue === null || rawValue === ''
    ? monitoringEngine.DEFAULT_CHECK_INTERVAL_MINUTES
    : Number(rawValue);

  if (!Number.isInteger(val)) {
    const err = new Error('Monitoring interval must be a whole number of minutes');
    err.statusCode = 400;
    throw err;
  }

  if (val === 1) {
    if (!isDemoMode || !monitoringEngine.isApprovedDemoTarget(targetUrl)) {
      const err = new Error(
        `One-minute interval is restricted to approved demonstration targets in demo mode; minimum normal interval is ${monitoringEngine.MIN_NORMAL_INTERVAL_MINUTES} minutes`
      );
      err.statusCode = 400;
      throw err;
    }
    return 1;
  }

  if (val < monitoringEngine.MIN_NORMAL_INTERVAL_MINUTES || val > monitoringEngine.MAX_INTERVAL_MINUTES) {
    const err = new Error(
      `Check interval must be between ${monitoringEngine.MIN_NORMAL_INTERVAL_MINUTES} and ${monitoringEngine.MAX_INTERVAL_MINUTES} minutes`
    );
    err.statusCode = 400;
    throw err;
  }

  return val;
}

async function getSchedulerStateRow() {
  const res = await pool.query("SELECT * FROM monitoring_scheduler_state WHERE id = 'default'");
  return res.rows[0] || null;
}

/**
 * List applications owned strictly by the authenticated user.
 * GET /api/applications
 */
const listApplications = async (req, res, next) => {
  try {
    const [appsRes, schedulerState] = await Promise.all([
      pool.query(
        `SELECT * FROM monitored_applications
         WHERE owner_user_id = $1
         ORDER BY created_at DESC`,
        [req.user.id]
      ),
      getSchedulerStateRow(),
    ]);

    const globalEnabled = monitoringEngine.isMonitoringGloballyEnabled();
    const applications = appsRes.rows.map((app) =>
      monitoringEngine.enrichApplicationState(app, schedulerState, globalEnabled)
    );

    res.json({
      applications,
      limits: {
        per_user_max: monitoringEngine.MAX_APPS_PER_USER,
        user_count: applications.length,
        min_interval_minutes: monitoringEngine.MIN_NORMAL_INTERVAL_MINUTES,
        manual_cooldown_seconds: monitoringEngine.MANUAL_CHECK_COOLDOWN_SECONDS,
      },
      monitoring_enabled_globally: globalEnabled,
      scheduler: schedulerState,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Get single application owned by req.user.id.
 * GET /api/applications/:id
 */
const getApplicationById = async (req, res, next) => {
  try {
    const appId = parsePositiveId(req.params.id);
    if (!appId) {
      return res.status(400).json({ error: { message: 'Invalid application ID', status: 400 } });
    }

    const [appRes, schedulerState] = await Promise.all([
      pool.query(
        'SELECT * FROM monitored_applications WHERE id = $1 AND owner_user_id = $2',
        [appId, req.user.id]
      ),
      getSchedulerStateRow(),
    ]);

    if (appRes.rows.length === 0) {
      return res.status(404).json({ error: { message: 'Application not found', status: 404 } });
    }

    const enriched = monitoringEngine.enrichApplicationState(
      appRes.rows[0],
      schedulerState,
      monitoringEngine.isMonitoringGloballyEnabled()
    );

    res.json({ application: enriched });
  } catch (err) {
    next(err);
  }
};

/**
 * Register a new monitored application (starts in pending_verification state).
 * POST /api/applications
 */
const createApplication = async (req, res, next) => {
  try {
    const {
      name,
      target_url,
      description = '',
      expected_status = 200,
      response_time_threshold_ms = 2000,
      check_interval_minutes = monitoringEngine.DEFAULT_CHECK_INTERVAL_MINUTES,
      consecutive_failure_threshold = 2,
      is_demo_mode = false,
    } = req.body || {};

    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: { message: 'Application name is required', status: 400 } });
    }
    const trimmedName = name.trim().slice(0, 120);

    // SSRF & URL validation (syntax + DNS resolution check)
    const { normalizedUrl, origin, hostname } = ssrfGuard.validateTargetUrlSyntax(target_url);
    await ssrfGuard.resolveAndValidateHost(hostname);

    const expectedStatusNum = Number(expected_status);
    if (!Number.isInteger(expectedStatusNum) || expectedStatusNum < 100 || expectedStatusNum > 599) {
      return res.status(400).json({
        error: { message: 'Expected HTTP status must be an integer between 100 and 599', status: 400 },
      });
    }

    const thresholdMsNum = Number(response_time_threshold_ms);
    if (!Number.isInteger(thresholdMsNum) || thresholdMsNum < 100 || thresholdMsNum > 30000) {
      return res.status(400).json({
        error: { message: 'Response time threshold must be between 100 and 30000 ms', status: 400 },
      });
    }

    const failureThresholdNum = Number(consecutive_failure_threshold);
    if (!Number.isInteger(failureThresholdNum) || failureThresholdNum < 1 || failureThresholdNum > 5) {
      return res.status(400).json({
        error: { message: 'Consecutive failure threshold must be between 1 and 5', status: 400 },
      });
    }

    const demoFlag = Boolean(is_demo_mode);
    const intervalMin = normalizeIntervalMinutes(check_interval_minutes, demoFlag, normalizedUrl);

    // Enforce free-tier limits safely inside transaction
    const client = await pool.connect();
    let createdApp;
    try {
      await client.query('BEGIN');
      await client.query("SELECT pg_advisory_xact_lock(hashtext('app_create_quota'))");

      const userCountRes = await client.query(
        'SELECT COUNT(*) FROM monitored_applications WHERE owner_user_id = $1',
        [req.user.id]
      );
      if (parseInt(userCountRes.rows[0].count, 10) >= monitoringEngine.MAX_APPS_PER_USER) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: {
            message: `Per-user application limit reached (maximum ${monitoringEngine.MAX_APPS_PER_USER} applications)`,
            status: 400,
          },
        });
      }

      const globalCountRes = await client.query('SELECT COUNT(*) FROM monitored_applications');
      if (parseInt(globalCountRes.rows[0].count, 10) >= monitoringEngine.MAX_GLOBAL_APPS) {
        await client.query('ROLLBACK');
        return res.status(429).json({
          error: {
            message: `Global deployment limit reached (maximum ${monitoringEngine.MAX_GLOBAL_APPS} applications)`,
            status: 429,
          },
        });
      }

      const effectiveDemoMode = demoFlag && monitoringEngine.isApprovedDemoTarget(normalizedUrl);
      const demoExpiresAt = effectiveDemoMode
        ? new Date(Date.now() + monitoringEngine.DEMO_MODE_TTL_HOURS * 60 * 60 * 1000)
        : null;
      const verificationToken = `healops-verify-${crypto.randomBytes(16).toString('hex')}`;
      const insertRes = await client.query(
        `INSERT INTO monitored_applications (
          owner_user_id, name, target_url, origin, description,
          expected_status, response_time_threshold_ms, check_interval_minutes,
          consecutive_failure_threshold, is_enabled, is_demo_mode, demo_expires_at,
          ownership_verified, verification_token, current_state
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, TRUE, $10, $11, FALSE, $12, 'pending_verification')
        RETURNING *`,
        [
          req.user.id,
          trimmedName,
          normalizedUrl,
          origin,
          String(description || '').trim(),
          expectedStatusNum,
          thresholdMsNum,
          intervalMin,
          failureThresholdNum,
          effectiveDemoMode,
          demoExpiresAt,
          verificationToken,
        ]
      );
      createdApp = insertRes.rows[0];
      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK').catch(() => {});
      throw txErr;
    } finally {
      client.release();
    }

    const schedulerState = await getSchedulerStateRow();
    const enriched = monitoringEngine.enrichApplicationState(createdApp, schedulerState);

    res.status(201).json({
      application: enriched,
      verification_instructions: {
        url: `${origin}/.well-known/healops-verification.txt`,
        token: createdApp.verification_token,
        method: 'Host this exact verification token at the HTTPS well-known path above, then click Verify Ownership.',
      },
    });
  } catch (err) {
    if (err.code === 'SSRF_BLOCKED' || err.code === 'UNSAFE_PROTOCOL' || err.code === 'CREDENTIALS_NOT_ALLOWED' || err.code === 'PORT_NOT_ALLOWED' || err.code === 'INVALID_URL' || err.code === 'INVALID_HOST') {
      return res.status(400).json({ error: { message: err.message, status: 400, code: err.code } });
    }
    if (err.failureType === 'DNSResolutionFailure') {
      return res.status(400).json({ error: { message: err.message, status: 400, code: 'DNS_RESOLUTION_FAILED' } });
    }
    next(err);
  }
};

/**
 * Update configuration of an owned application.
 * PATCH /api/applications/:id
 */
const updateApplication = async (req, res, next) => {
  try {
    const appId = parsePositiveId(req.params.id);
    if (!appId) {
      return res.status(400).json({ error: { message: 'Invalid application ID', status: 400 } });
    }

    const existingRes = await pool.query(
      'SELECT * FROM monitored_applications WHERE id = $1 AND owner_user_id = $2',
      [appId, req.user.id]
    );
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ error: { message: 'Application not found', status: 404 } });
    }
    const existing = existingRes.rows[0];

    const body = req.body || {};
    const name = body.name !== undefined ? String(body.name).trim().slice(0, 120) : existing.name;
    if (!name) {
      return res.status(400).json({ error: { message: 'Application name cannot be empty', status: 400 } });
    }

    const description = body.description !== undefined ? String(body.description).trim() : existing.description;
    const expectedStatus = body.expected_status !== undefined ? Number(body.expected_status) : existing.expected_status;
    if (!Number.isInteger(expectedStatus) || expectedStatus < 100 || expectedStatus > 599) {
      return res.status(400).json({ error: { message: 'Invalid expected HTTP status', status: 400 } });
    }

    const thresholdMs = body.response_time_threshold_ms !== undefined
      ? Number(body.response_time_threshold_ms)
      : existing.response_time_threshold_ms;
    if (!Number.isInteger(thresholdMs) || thresholdMs < 100 || thresholdMs > 30000) {
      return res.status(400).json({ error: { message: 'Response time threshold must be 100..30000 ms', status: 400 } });
    }

    const failureThreshold = body.consecutive_failure_threshold !== undefined
      ? Number(body.consecutive_failure_threshold)
      : existing.consecutive_failure_threshold;
    if (!Number.isInteger(failureThreshold) || failureThreshold < 1 || failureThreshold > 5) {
      return res.status(400).json({ error: { message: 'Failure threshold must be 1..5', status: 400 } });
    }

    let nextTargetUrl = existing.target_url;
    let nextOrigin = existing.origin;
    let ownershipVerified = existing.ownership_verified;
    let verificationToken = existing.verification_token;
    let currentState = existing.current_state;
    let verifiedAt = existing.verified_at;

    if (body.target_url !== undefined && body.target_url.trim() !== existing.target_url) {
      const validated = ssrfGuard.validateTargetUrlSyntax(body.target_url);
      await ssrfGuard.resolveAndValidateHost(validated.hostname);
      nextTargetUrl = validated.normalizedUrl;
      nextOrigin = validated.origin;
      if (nextOrigin !== existing.origin) {
        // Require fresh ownership verification if origin changed
        ownershipVerified = false;
        verifiedAt = null;
        verificationToken = `healops-verify-${crypto.randomBytes(16).toString('hex')}`;
        currentState = 'pending_verification';
      }
    }

    const nextDemoMode = body.is_demo_mode !== undefined ? Boolean(body.is_demo_mode) : existing.is_demo_mode;
    const effectiveDemoMode = nextDemoMode && monitoringEngine.isApprovedDemoTarget(nextTargetUrl);
    const nextDemoExpiresAt = effectiveDemoMode
      ? existing.demo_expires_at || new Date(Date.now() + monitoringEngine.DEMO_MODE_TTL_HOURS * 60 * 60 * 1000)
      : null;
    const nextInterval = body.check_interval_minutes !== undefined
      ? normalizeIntervalMinutes(body.check_interval_minutes, effectiveDemoMode, nextTargetUrl)
      : existing.check_interval_minutes;

    const updateRes = await pool.query(
      `UPDATE monitored_applications
       SET name = $1,
           target_url = $2,
           origin = $3,
           description = $4,
           expected_status = $5,
           response_time_threshold_ms = $6,
           check_interval_minutes = $7,
           consecutive_failure_threshold = $8,
           is_demo_mode = $9,
           demo_expires_at = $10,
           ownership_verified = $11,
           verification_token = $12,
           verified_at = $13,
           current_state = $14,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $15 AND owner_user_id = $16
       RETURNING *`,
      [
        name,
        nextTargetUrl,
        nextOrigin,
        description,
        expectedStatus,
        thresholdMs,
        nextInterval,
        failureThreshold,
        effectiveDemoMode,
        nextDemoExpiresAt,
        ownershipVerified,
        verificationToken,
        verifiedAt,
        currentState,
        appId,
        req.user.id,
      ]
    );

    const schedulerState = await getSchedulerStateRow();
    res.json({
      application: monitoringEngine.enrichApplicationState(updateRes.rows[0], schedulerState),
    });
  } catch (err) {
    if (err.code === 'SSRF_BLOCKED' || err.code === 'UNSAFE_PROTOCOL' || err.code === 'INVALID_URL') {
      return res.status(400).json({ error: { message: err.message, status: 400 } });
    }
    next(err);
  }
};

/**
 * Delete owned application and cascade its check history & private incidents.
 * DELETE /api/applications/:id
 */
const deleteApplication = async (req, res, next) => {
  try {
    const appId = parsePositiveId(req.params.id);
    if (!appId) {
      return res.status(400).json({ error: { message: 'Invalid application ID', status: 400 } });
    }

    const delRes = await pool.query(
      'DELETE FROM monitored_applications WHERE id = $1 AND owner_user_id = $2 RETURNING id, name',
      [appId, req.user.id]
    );

    if (delRes.rows.length === 0) {
      return res.status(404).json({ error: { message: 'Application not found', status: 404 } });
    }

    res.json({ message: 'Application deleted successfully', id: delRes.rows[0].id });
  } catch (err) {
    next(err);
  }
};

/**
 * Verify HTTPS origin ownership via SSRF-protected fetch of /.well-known/healops-verification.txt.
 * POST /api/applications/:id/verify
 */
const verifyApplicationOwnership = async (req, res, next) => {
  try {
    const appId = parsePositiveId(req.params.id);
    if (!appId) {
      return res.status(400).json({ error: { message: 'Invalid application ID', status: 400 } });
    }

    const appRes = await pool.query(
      'SELECT * FROM monitored_applications WHERE id = $1 AND owner_user_id = $2',
      [appId, req.user.id]
    );
    if (appRes.rows.length === 0) {
      return res.status(404).json({ error: { message: 'Application not found', status: 404 } });
    }
    const app = appRes.rows[0];

    const verifyResult = await httpMonitor.verifyOriginOwnership(app);
    if (!verifyResult.verified) {
      return res.status(400).json({
        error: {
          message: verifyResult.reason,
          status: 400,
          verification_url: verifyResult.verificationUrl,
          http_status: verifyResult.statusCode,
        },
      });
    }

    const nextState = app.is_enabled
      ? app.last_checked_at
        ? app.current_state === 'pending_verification'
          ? 'pending_first_check'
          : app.current_state
        : 'pending_first_check'
      : 'paused';

    const updRes = await pool.query(
      `UPDATE monitored_applications
       SET ownership_verified = TRUE,
           verified_at = CURRENT_TIMESTAMP,
           current_state = $1,
           next_check_at = COALESCE(next_check_at, CURRENT_TIMESTAMP),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2 AND owner_user_id = $3
       RETURNING *`,
      [nextState, appId, req.user.id]
    );

    const schedulerState = await getSchedulerStateRow();
    res.json({
      verified: true,
      message: verifyResult.reason,
      application: monitoringEngine.enrichApplicationState(updRes.rows[0], schedulerState),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Pause recurring checks for an owned application.
 * POST /api/applications/:id/pause
 */
const pauseApplication = async (req, res, next) => {
  try {
    const appId = parsePositiveId(req.params.id);
    if (!appId) {
      return res.status(400).json({ error: { message: 'Invalid application ID', status: 400 } });
    }

    const updRes = await pool.query(
      `UPDATE monitored_applications
       SET is_enabled = FALSE,
           current_state = CASE WHEN ownership_verified THEN 'paused' ELSE 'pending_verification' END,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND owner_user_id = $2
       RETURNING *`,
      [appId, req.user.id]
    );

    if (updRes.rows.length === 0) {
      return res.status(404).json({ error: { message: 'Application not found', status: 404 } });
    }

    const schedulerState = await getSchedulerStateRow();
    res.json({
      application: monitoringEngine.enrichApplicationState(updRes.rows[0], schedulerState),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Resume recurring checks for an owned application.
 * POST /api/applications/:id/resume
 */
const resumeApplication = async (req, res, next) => {
  try {
    const appId = parsePositiveId(req.params.id);
    if (!appId) {
      return res.status(400).json({ error: { message: 'Invalid application ID', status: 400 } });
    }

    const existingRes = await pool.query(
      'SELECT * FROM monitored_applications WHERE id = $1 AND owner_user_id = $2',
      [appId, req.user.id]
    );
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ error: { message: 'Application not found', status: 404 } });
    }
    const existing = existingRes.rows[0];

    if (!existing.ownership_verified) {
      return res.status(400).json({
        error: { message: 'Verify application ownership before resuming monitoring', status: 400 },
      });
    }

    const resumedState = existing.last_checked_at
      ? existing.consecutive_failures >= existing.consecutive_failure_threshold
        ? 'down'
        : existing.consecutive_failures > 0 || existing.last_failure_type === 'HighResponseTime'
        ? 'degraded'
        : 'healthy'
      : 'pending_first_check';

    const updRes = await pool.query(
      `UPDATE monitored_applications
       SET is_enabled = TRUE,
           current_state = $1,
           next_check_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2 AND owner_user_id = $3
       RETURNING *`,
      [resumedState, appId, req.user.id]
    );

    const schedulerState = await getSchedulerStateRow();
    res.json({
      application: monitoringEngine.enrichApplicationState(updRes.rows[0], schedulerState),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Execute an immediate rate-limited check for an owned & verified application.
 * POST /api/applications/:id/check
 */
const checkApplicationNow = async (req, res, next) => {
  try {
    const appId = parsePositiveId(req.params.id);
    if (!appId) {
      return res.status(400).json({ error: { message: 'Invalid application ID', status: 400 } });
    }

    const appRes = await pool.query(
      'SELECT * FROM monitored_applications WHERE id = $1 AND owner_user_id = $2',
      [appId, req.user.id]
    );
    if (appRes.rows.length === 0) {
      return res.status(404).json({ error: { message: 'Application not found', status: 404 } });
    }

    const outcome = await monitoringEngine.runManualCheckForApp(appRes.rows[0]);
    const schedulerState = await getSchedulerStateRow();

    res.status(200).json({
      application: monitoringEngine.enrichApplicationState(outcome.application, schedulerState),
      check: outcome.check,
      incident_action: outcome.incidentAction,
      incident: outcome.incident,
    });
  } catch (err) {
    if (err.statusCode === 403 || err.statusCode === 429) {
      return res.status(err.statusCode).json({
        error: {
          message: err.message,
          status: err.statusCode,
          retry_after_seconds: err.retryAfterSeconds || null,
        },
      });
    }
    next(err);
  }
};

/**
 * Retrieve 7-day check history and availability summary for an owned application.
 * GET /api/applications/:id/checks
 */
const getApplicationChecks = async (req, res, next) => {
  try {
    const appId = parsePositiveId(req.params.id);
    if (!appId) {
      return res.status(400).json({ error: { message: 'Invalid application ID', status: 400 } });
    }

    const appRes = await pool.query(
      'SELECT * FROM monitored_applications WHERE id = $1 AND owner_user_id = $2',
      [appId, req.user.id]
    );
    if (appRes.rows.length === 0) {
      return res.status(404).json({ error: { message: 'Application not found', status: 404 } });
    }

    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));

    const [checksRes, summaryRes, incRes] = await Promise.all([
      pool.query(
        `SELECT * FROM monitoring_checks
         WHERE application_id = $1
         ORDER BY checked_at DESC
         LIMIT $2`,
        [appId, limit]
      ),
      pool.query(
        `SELECT
           COUNT(*) AS total_checks,
           COUNT(*) FILTER (WHERE success = TRUE AND (failure_type IS NULL OR failure_type != 'HighResponseTime')) AS healthy_checks,
           COUNT(*) FILTER (WHERE success = TRUE AND failure_type = 'HighResponseTime') AS degraded_checks,
           COUNT(*) FILTER (WHERE success = FALSE) AS failed_checks,
           ROUND(AVG(response_time_ms)) AS avg_response_time_ms
         FROM monitoring_checks
         WHERE application_id = $1`,
        [appId]
      ),
      pool.query(
        `SELECT * FROM incidents
         WHERE application_id = $1 AND owner_user_id = $2
         ORDER BY last_seen_at DESC
         LIMIT 20`,
        [appId, req.user.id]
      ),
    ]);

    const summaryRow = summaryRes.rows[0];
    const totalChecks = parseInt(summaryRow.total_checks, 10);
    const passingChecks = parseInt(summaryRow.healthy_checks, 10) + parseInt(summaryRow.degraded_checks, 10);

    res.json({
      application: appRes.rows[0],
      checks: checksRes.rows,
      incidents: incRes.rows,
      summary: {
        total_checks: totalChecks,
        healthy_checks: parseInt(summaryRow.healthy_checks, 10),
        degraded_checks: parseInt(summaryRow.degraded_checks, 10),
        failed_checks: parseInt(summaryRow.failed_checks, 10),
        availability_percent: totalChecks > 0 ? Math.round((passingChecks / totalChecks) * 1000) / 10 : null,
        avg_response_time_ms: summaryRow.avg_response_time_ms ? parseInt(summaryRow.avg_response_time_ms, 10) : null,
      },
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  listApplications,
  getApplicationById,
  createApplication,
  updateApplication,
  deleteApplication,
  verifyApplicationOwnership,
  pauseApplication,
  resumeApplication,
  checkApplicationNow,
  getApplicationChecks,
};
