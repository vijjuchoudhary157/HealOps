const { pool } = require('../db');
const { safeTokenCompare } = require('../config/security');
const monitoringEngine = require('../services/monitoringEngine.service');
const { analyzeMonitoringIncident } = require('../services/monitoringAnalysis.service');

function parsePositiveId(raw) {
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) return null;
  return num;
}

/**
 * External scheduler endpoint for free-tier cloud cron execution (e.g. cron-job.org).
 * POST /api/monitoring/run
 * Authenticated exclusively via Authorization: Bearer <MONITORING_CRON_SECRET>.
 * Ignores any request body URLs and loads only verified, enabled, due apps from PostgreSQL.
 */
const runScheduledChecks = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        error: { message: 'Unauthorized: Missing or invalid Authorization header', status: 401 },
      });
    }

    const expectedSecret = (process.env.MONITORING_CRON_SECRET || '').trim();
    if (!expectedSecret) {
      return res.status(503).json({
        error: { message: 'Monitoring scheduler secret is not configured on this server', status: 503 },
      });
    }

    const providedSecret = authHeader.slice('Bearer '.length).trim();
    if (!safeTokenCompare(providedSecret, expectedSecret)) {
      return res.status(403).json({
        error: { message: 'Forbidden: Invalid monitoring scheduler token', status: 403 },
      });
    }

    const summary = await monitoringEngine.executeScheduledRun();
    return res.status(200).json(summary);
  } catch (err) {
    next(err);
  }
};

/**
 * Private user-scoped overview for Dashboard & Monitoring pages.
 * GET /api/monitoring/overview
 */
const getMonitoringOverview = async (req, res, next) => {
  try {
    const userId = req.user.id;

    const [appsRes, incStatsRes, recentIncRes, recentChecksRes, schedulerRes] = await Promise.all([
      pool.query(
        'SELECT * FROM monitored_applications WHERE owner_user_id = $1 ORDER BY created_at DESC',
        [userId]
      ),
      pool.query(
        `SELECT
           COUNT(*) AS total,
           COUNT(*) FILTER (WHERE status = 'firing') AS firing,
           COUNT(*) FILTER (WHERE status = 'acknowledged') AS acknowledged,
           COUNT(*) FILTER (WHERE status = 'resolved') AS resolved,
           COUNT(*) FILTER (WHERE severity = 'critical') AS critical,
           COUNT(*) FILTER (WHERE severity = 'warning') AS warning
         FROM incidents
         WHERE application_id IS NOT NULL AND owner_user_id = $1`,
        [userId]
      ),
      pool.query(
        `SELECT i.*, ma.name AS application_name, ma.target_url AS application_url
         FROM incidents i
         JOIN monitored_applications ma ON i.application_id = ma.id
         WHERE i.application_id IS NOT NULL AND i.owner_user_id = $1
         ORDER BY
           CASE WHEN i.status = 'firing' THEN 1 WHEN i.status = 'acknowledged' THEN 2 ELSE 3 END,
           i.last_seen_at DESC
         LIMIT 5`,
        [userId]
      ),
      pool.query(
        `SELECT mc.*, ma.name AS application_name, ma.target_url AS application_url
         FROM monitoring_checks mc
         JOIN monitored_applications ma ON mc.application_id = ma.id
         WHERE ma.owner_user_id = $1
         ORDER BY mc.checked_at DESC
         LIMIT 15`,
        [userId]
      ),
      pool.query("SELECT * FROM monitoring_scheduler_state WHERE id = 'default'"),
    ]);

    const schedulerState = schedulerRes.rows[0] || null;
    const globalEnabled = monitoringEngine.isMonitoringGloballyEnabled();
    const applications = appsRes.rows.map((app) =>
      monitoringEngine.enrichApplicationState(app, schedulerState, globalEnabled)
    );

    const stateCounts = {
      total: applications.length,
      healthy: 0,
      degraded: 0,
      down: 0,
      paused: 0,
      pending_verification: 0,
      pending_first_check: 0,
      stale: 0,
      monitoring_unavailable: 0,
    };
    for (const app of applications) {
      if (stateCounts[app.display_state] !== undefined) {
        stateCounts[app.display_state] += 1;
      }
    }

    const incRow = incStatsRes.rows[0];

    res.json({
      applications_summary: stateCounts,
      applications,
      incidents_summary: {
        total: parseInt(incRow.total, 10),
        by_status: {
          firing: parseInt(incRow.firing, 10),
          acknowledged: parseInt(incRow.acknowledged, 10),
          resolved: parseInt(incRow.resolved, 10),
        },
        by_severity: {
          critical: parseInt(incRow.critical, 10),
          warning: parseInt(incRow.warning, 10),
        },
      },
      recent_incidents: recentIncRes.rows,
      recent_checks: recentChecksRes.rows,
      scheduler: {
        globally_enabled: globalEnabled,
        enabled: schedulerState ? schedulerState.enabled : true,
        last_run_started_at: schedulerState?.last_run_started_at || null,
        last_run_completed_at: schedulerState?.last_run_completed_at || null,
        last_run_status: schedulerState?.last_run_status || null,
        last_run_checked_count: schedulerState?.last_run_checked_count || 0,
        last_run_error: schedulerState?.last_run_error || null,
        daily_checks_count: schedulerState?.daily_checks_count || 0,
        daily_checks_limit: monitoringEngine.MAX_DAILY_CHECKS,
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * List private application-linked incidents belonging to the authenticated user ONLY.
 * GET /api/monitoring/incidents
 */
const listMonitoringIncidents = async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const offset = (page - 1) * limit;

    const { status, severity, search, application_id } = req.query;
    const conditions = ['i.application_id IS NOT NULL', 'i.owner_user_id = $1'];
    const params = [req.user.id];
    let idx = 2;

    if (application_id) {
      const parsedAppId = parsePositiveId(application_id);
      if (parsedAppId) {
        conditions.push(`i.application_id = $${idx++}`);
        params.push(parsedAppId);
      }
    }

    if (status && status !== 'all') {
      conditions.push(`i.status = $${idx++}`);
      params.push(status);
    }

    if (severity && severity !== 'all') {
      conditions.push(`i.severity = $${idx++}`);
      params.push(severity);
    }

    if (search && search.trim()) {
      conditions.push(
        `(i.alertname ILIKE $${idx} OR i.summary ILIKE $${idx} OR i.fingerprint ILIKE $${idx} OR ma.name ILIKE $${idx})`
      );
      params.push(`%${search.trim()}%`);
      idx++;
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;

    const countRes = await pool.query(
      `SELECT COUNT(*) FROM incidents i JOIN monitored_applications ma ON i.application_id = ma.id ${whereClause}`,
      params
    );
    const total = parseInt(countRes.rows[0].count, 10);

    const dataRes = await pool.query(
      `SELECT i.*, ma.name AS application_name, ma.target_url AS application_url, ma.origin AS application_origin
       FROM incidents i
       JOIN monitored_applications ma ON i.application_id = ma.id
       ${whereClause}
       ORDER BY
         CASE WHEN i.status = 'firing' THEN 1 WHEN i.status = 'acknowledged' THEN 2 ELSE 3 END,
         i.last_seen_at DESC
       LIMIT $${idx++} OFFSET $${idx++}`,
      [...params, limit, offset]
    );

    res.json({
      incidents: dataRes.rows,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Get single private monitoring incident (owner-verified).
 * GET /api/monitoring/incidents/:id
 */
const getMonitoringIncidentById = async (req, res, next) => {
  try {
    const incidentId = parsePositiveId(req.params.id);
    if (!incidentId) {
      return res.status(400).json({ error: { message: 'Invalid incident ID', status: 400 } });
    }

    const incRes = await pool.query(
      `SELECT i.*, ma.name AS application_name, ma.target_url AS application_url, ma.origin AS application_origin
       FROM incidents i
       JOIN monitored_applications ma ON i.application_id = ma.id
       WHERE i.id = $1 AND i.application_id IS NOT NULL AND i.owner_user_id = $2`,
      [incidentId, req.user.id]
    );

    if (incRes.rows.length === 0) {
      return res.status(404).json({ error: { message: 'Incident not found', status: 404 } });
    }
    const incident = incRes.rows[0];

    const [timelineRes, checksRes] = await Promise.all([
      pool.query(
        'SELECT * FROM incident_events WHERE incident_id = $1 ORDER BY created_at ASC',
        [incidentId]
      ),
      pool.query(
        'SELECT * FROM monitoring_checks WHERE application_id = $1 ORDER BY checked_at DESC LIMIT 10',
        [incident.application_id]
      ),
    ]);

    res.json({
      incident,
      timeline: timelineRes.rows,
      recent_checks: checksRes.rows,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Acknowledge / resolve / reopen a private monitoring incident (owner-verified).
 * PATCH /api/monitoring/incidents/:id
 */
const updateMonitoringIncidentStatus = async (req, res, next) => {
  try {
    const incidentId = parsePositiveId(req.params.id);
    if (!incidentId) {
      return res.status(400).json({ error: { message: 'Invalid incident ID', status: 400 } });
    }

    const { status } = req.body || {};
    const allowedStatuses = ['firing', 'acknowledged', 'resolved'];
    if (!status || !allowedStatuses.includes(status)) {
      return res.status(400).json({
        error: { message: `Invalid status. Must be one of: ${allowedStatuses.join(', ')}`, status: 400 },
      });
    }

    const checkRes = await pool.query(
      `SELECT * FROM incidents
       WHERE id = $1 AND application_id IS NOT NULL AND owner_user_id = $2`,
      [incidentId, req.user.id]
    );
    if (checkRes.rows.length === 0) {
      return res.status(404).json({ error: { message: 'Incident not found', status: 404 } });
    }

    const prev = checkRes.rows[0];
    const resolvedAtValue = status === 'resolved' ? new Date() : status === 'firing' ? null : prev.resolved_at;

    const updRes = await pool.query(
      `UPDATE incidents
       SET status = $1,
           resolved_at = $2,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $3 AND owner_user_id = $4
       RETURNING *`,
      [status, resolvedAtValue, incidentId, req.user.id]
    );

    const userEmail = req.user?.email || 'owner';
    await pool.query(
      `INSERT INTO incident_events (incident_id, event_type, summary, details)
       VALUES ($1, $2, $3, $4)`,
      [
        incidentId,
        status,
        `Application incident marked as ${status} by ${userEmail}`,
        JSON.stringify({ previous_status: prev.status, new_status: status, updated_by: userEmail }),
      ]
    );

    res.json({ incident: updRes.rows[0] });
  } catch (err) {
    next(err);
  }
};

/**
 * Generate & store evidence-based monitoring RCA for an owned application incident.
 * POST /api/monitoring/incidents/:id/analyze
 */
const triggerMonitoringIncidentAnalysis = async (req, res, next) => {
  try {
    const incidentId = parsePositiveId(req.params.id);
    if (!incidentId) {
      return res.status(400).json({ error: { message: 'Invalid incident ID', status: 400 } });
    }

    const incRes = await pool.query(
      `SELECT * FROM incidents
       WHERE id = $1 AND application_id IS NOT NULL AND owner_user_id = $2`,
      [incidentId, req.user.id]
    );
    if (incRes.rows.length === 0) {
      return res.status(404).json({ error: { message: 'Incident not found', status: 404 } });
    }
    const incident = incRes.rows[0];

    const [appRes, checksRes, timelineRes] = await Promise.all([
      pool.query('SELECT * FROM monitored_applications WHERE id = $1 AND owner_user_id = $2', [
        incident.application_id,
        req.user.id,
      ]),
      pool.query('SELECT * FROM monitoring_checks WHERE application_id = $1 ORDER BY checked_at DESC LIMIT 15', [
        incident.application_id,
      ]),
      pool.query('SELECT * FROM incident_events WHERE incident_id = $1 ORDER BY created_at ASC', [incidentId]),
    ]);

    const app = appRes.rows[0] || null;
    const result = analyzeMonitoringIncident(incident, app, checksRes.rows, timelineRes.rows);

    const insertRes = await pool.query(
      `INSERT INTO incident_analyses (
        incident_id, analysis_type, provider, model, probable_root_cause,
        explanation, evidence, recommended_actions, confidence, status
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'completed')
      RETURNING *`,
      [
        incidentId,
        result.analysis_type,
        result.provider,
        result.model,
        result.probable_root_cause,
        result.explanation,
        JSON.stringify(result.evidence),
        JSON.stringify(result.recommended_actions),
        result.confidence,
      ]
    );
    const savedAnalysis = insertRes.rows[0];

    await pool.query(
      `INSERT INTO incident_events (incident_id, event_type, summary, details)
       VALUES ($1, 'analysis_generated', $2, $3)`,
      [
        incidentId,
        `Monitoring root cause analysis generated (${savedAnalysis.provider})`,
        JSON.stringify({ analysis_id: savedAnalysis.id, probable_root_cause: savedAnalysis.probable_root_cause }),
      ]
    );

    res.status(201).json({
      message: 'Monitoring root cause analysis generated successfully',
      analysis: savedAnalysis,
      incident,
      application: app,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Retrieve saved monitoring RCA for an owned application incident.
 * GET /api/monitoring/incidents/:id/analysis
 */
const getMonitoringIncidentAnalysis = async (req, res, next) => {
  try {
    const incidentId = parsePositiveId(req.params.id);
    if (!incidentId) {
      return res.status(400).json({ error: { message: 'Invalid incident ID', status: 400 } });
    }

    const incRes = await pool.query(
      `SELECT * FROM incidents
       WHERE id = $1 AND application_id IS NOT NULL AND owner_user_id = $2`,
      [incidentId, req.user.id]
    );
    if (incRes.rows.length === 0) {
      return res.status(404).json({ error: { message: 'Incident not found', status: 404 } });
    }
    const incident = incRes.rows[0];

    const [analysisRes, appRes] = await Promise.all([
      pool.query(
        'SELECT * FROM incident_analyses WHERE incident_id = $1 ORDER BY created_at DESC LIMIT 1',
        [incidentId]
      ),
      pool.query('SELECT * FROM monitored_applications WHERE id = $1 AND owner_user_id = $2', [
        incident.application_id,
        req.user.id,
      ]),
    ]);

    res.json({
      incident_id: incidentId,
      incident,
      application: appRes.rows[0] || null,
      analysis: analysisRes.rows[0] || null,
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  runScheduledChecks,
  getMonitoringOverview,
  listMonitoringIncidents,
  getMonitoringIncidentById,
  updateMonitoringIncidentStatus,
  triggerMonitoringIncidentAnalysis,
  getMonitoringIncidentAnalysis,
};
