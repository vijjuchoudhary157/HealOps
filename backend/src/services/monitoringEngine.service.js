const crypto = require('crypto');
const { pool } = require('../db');
const httpMonitor = require('./httpMonitor.service');

const MAX_APPS_PER_USER = parseInt(process.env.MONITORING_MAX_APPS_PER_USER || '3', 10);
const MAX_GLOBAL_APPS = parseInt(process.env.MONITORING_MAX_GLOBAL_APPS || '10', 10);
const DEFAULT_CHECK_INTERVAL_MINUTES = 10;
const MIN_NORMAL_INTERVAL_MINUTES = 5;
const MAX_INTERVAL_MINUTES = 60;
const MANUAL_CHECK_COOLDOWN_SECONDS = parseInt(process.env.MONITORING_MANUAL_COOLDOWN_SEC || '15', 10);
const MAX_CHECKS_PER_RUN = parseInt(process.env.MONITORING_MAX_CHECKS_PER_RUN || '5', 10);
const MAX_DAILY_CHECKS = parseInt(process.env.MONITORING_MAX_DAILY_CHECKS || '500', 10);
const SCHEDULER_RUN_DEADLINE_MS = parseInt(process.env.MONITORING_SCHEDULER_DEADLINE_MS || '20000', 10);
const DEMO_MODE_TTL_HOURS = 24;
const HISTORY_RETENTION_DAYS = 7;
const APPROVED_DEMO_ORIGIN = (process.env.APPROVED_DEMO_ORIGIN || 'https://healops-backend-two.vercel.app')
  .trim()
  .replace(/\/+$/, '');
const APPROVED_DEMO_PATH = '/api/demo-target/health';

function isMonitoringGloballyEnabled(env = process.env) {
  const raw = (env.MONITORING_ENABLED || 'true').trim().toLowerCase();
  return raw !== 'false' && raw !== '0' && raw !== 'off';
}

function isApprovedDemoTarget(targetUrl) {
  try {
    const parsed = new URL(targetUrl);
    return (
      parsed.protocol === 'https:' &&
      parsed.origin === APPROVED_DEMO_ORIGIN &&
      parsed.pathname === APPROVED_DEMO_PATH &&
      !parsed.search &&
      !parsed.hash
    );
  } catch {
    return false;
  }
}

/**
 * Compute honest display state & staleness without ever conflating scheduler staleness
 * with an endpoint outage.
 */
function enrichApplicationState(app, schedulerState = null, globalEnabled = isMonitoringGloballyEnabled()) {
  const nowMs = Date.now();
  let isStale = false;
  let staleReason = null;

  if (!globalEnabled || (schedulerState && schedulerState.enabled === false)) {
    staleReason = 'Global monitoring scheduler is disabled';
  } else if (app.ownership_verified && app.is_enabled) {
    const overdueGraceMs = Math.max(Number(app.check_interval_minutes || 10) * 2, 15) * 60 * 1000;
    if (app.next_check_at) {
      const nextMs = new Date(app.next_check_at).getTime();
      if (nowMs - nextMs > overdueGraceMs) {
        isStale = true;
        staleReason = 'Scheduled check is overdue (external cron scheduler may be inactive or paused)';
      }
    } else if (schedulerState?.last_run_error) {
      isStale = true;
      staleReason = `Monitoring scheduler reported error: ${schedulerState.last_run_error}`;
    }
  }

  let displayState = app.current_state;
  if (!app.ownership_verified) {
    displayState = 'pending_verification';
  } else if (!app.is_enabled) {
    displayState = 'paused';
  } else if (!globalEnabled || (schedulerState && schedulerState.enabled === false)) {
    displayState = 'monitoring_unavailable';
  } else if (isStale) {
    displayState = 'stale';
  }

  return {
    ...app,
    display_state: displayState,
    is_stale: isStale,
    stale_reason: staleReason,
    monitoring_enabled_globally: globalEnabled,
  };
}

/**
 * Atomically record a real check result inside a serialized PostgreSQL transaction,
 * update application health state, open/deduplicate private app incidents once threshold is met,
 * and auto-resolve open incidents for THIS app upon confirmed recovery.
 */
async function recordCheckAndEvaluateIncident(
  applicationId,
  checkResult,
  triggeredBy = 'manual',
  options = {}
) {
  const { dailyCountAlreadyReserved = false } = options;
  const checkedAt = new Date();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    // Serialize concurrent checks for the same application ID
    await client.query("SELECT pg_advisory_xact_lock(hashtext('appmon_state:' || $1))", [
      String(applicationId),
    ]);

    const appRes = await client.query(
      'SELECT * FROM monitored_applications WHERE id = $1 FOR UPDATE',
      [applicationId]
    );
    if (appRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return null;
    }
    const app = appRes.rows[0];

    // Enforce SSRF blocks strictly without flagging an external endpoint as "down"
    const isSecurityBlock = checkResult.failureType === 'SSRFBlocked';

    const checkInsertRes = await client.query(
      `INSERT INTO monitoring_checks (
        application_id, triggered_by, success, status_code, response_time_ms,
        failure_type, error_message, resolved_ip, tls_authorized, checked_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      RETURNING *`,
      [
        app.id,
        triggeredBy,
        Boolean(checkResult.success),
        checkResult.statusCode ?? null,
        checkResult.responseTimeMs ?? null,
        checkResult.failureType ?? null,
        checkResult.errorMessage ?? null,
        checkResult.resolvedIp ?? null,
        checkResult.tlsAuthorized ?? null,
        checkedAt,
      ]
    );
    const savedCheck = checkInsertRes.rows[0];

    const isHealthy = Boolean(checkResult.success) && !checkResult.degraded;
    const isDegradedOnly = Boolean(checkResult.success) && Boolean(checkResult.degraded);

    // Expire temporary 1-minute demo mode after DEMO_MODE_TTL_HOURS
    let activeDemoMode = Boolean(app.is_demo_mode) && isApprovedDemoTarget(app.target_url);
    let activeDemoExpiresAt = app.demo_expires_at;
    let intervalMin = Math.max(1, Number(app.check_interval_minutes) || DEFAULT_CHECK_INTERVAL_MINUTES);
    if (activeDemoMode && activeDemoExpiresAt && new Date(activeDemoExpiresAt).getTime() <= checkedAt.getTime()) {
      activeDemoMode = false;
      activeDemoExpiresAt = null;
      intervalMin = Math.max(MIN_NORMAL_INTERVAL_MINUTES, DEFAULT_CHECK_INTERVAL_MINUTES);
    }

    const nextCheckAt = new Date(checkedAt.getTime() + intervalMin * 60 * 1000);
    const failureThreshold = Math.max(1, Number(app.consecutive_failure_threshold) || 2);

    let newConsecutiveFailures = app.consecutive_failures || 0;
    let newConsecutiveSuccesses = app.consecutive_successes || 0;
    let newState = app.current_state;
    let lastObservedFailureAt = app.last_observed_failure_at;
    let incidentAction = 'none';
    let affectedIncident = null;

    if (isHealthy) {
      newConsecutiveFailures = 0;
      newConsecutiveSuccesses += 1;
      newState = app.is_enabled ? 'healthy' : 'paused';

      // Auto-resolve ONLY non-resolved private incidents linked to THIS application
      const openIncidentsRes = await client.query(
        `SELECT * FROM incidents
         WHERE application_id = $1
           AND owner_user_id = $2
           AND status != 'resolved'
         FOR UPDATE`,
        [app.id, app.owner_user_id]
      );

      for (const openInc of openIncidentsRes.rows) {
        const resolvedRes = await client.query(
          `UPDATE incidents
           SET status = 'resolved',
               resolved_at = $1,
               last_seen_at = $1,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $2
           RETURNING *`,
          [checkedAt, openInc.id]
        );
        affectedIncident = resolvedRes.rows[0];
        incidentAction = 'resolved';

        await client.query(
          `INSERT INTO incident_events (
            incident_id, event_type, summary, details, created_at
          ) VALUES ($1, 'resolved', $2, $3, $4)`,
          [
            openInc.id,
            `Automatic recovery verified: HTTP ${checkResult.statusCode} in ${checkResult.responseTimeMs}ms`,
            JSON.stringify({
              application_id: app.id,
              status_code: checkResult.statusCode,
              response_time_ms: checkResult.responseTimeMs,
              triggered_by: triggeredBy,
            }),
            checkedAt,
          ]
        );
      }
    } else if (!isSecurityBlock) {
      newConsecutiveSuccesses = 0;
      newConsecutiveFailures += 1;
      lastObservedFailureAt = checkedAt;

      const failureType = checkResult.failureType || 'WebsiteDown';
      const severity = httpMonitor.FAILURE_SEVERITY_MAP[failureType] || 'warning';

      if (isDegradedOnly || newConsecutiveFailures < failureThreshold) {
        newState = 'degraded';
      } else {
        newState = 'down';
      }

      if (newConsecutiveFailures >= failureThreshold) {
        const fingerprint = `appmon-${app.id}-${failureType}`;
        const summary = `${app.name}: ${checkResult.errorMessage || failureType}`;
        const labels = {
          alertname: failureType,
          severity,
          component: app.name,
          origin: app.origin,
          target_url: app.target_url,
          failure_type: failureType,
          application_id: app.id,
          status_code: checkResult.statusCode ?? null,
          response_time_ms: checkResult.responseTimeMs ?? null,
          consecutive_failures: newConsecutiveFailures,
          source: 'application_monitor',
        };
        const annotations = {
          summary,
          description: `External HTTPS monitor recorded ${newConsecutiveFailures} consecutive check issue(s): ${checkResult.errorMessage || failureType}`,
        };

        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [fingerprint]);
        const existingRes = await client.query(
          'SELECT * FROM incidents WHERE fingerprint = $1 FOR UPDATE',
          [fingerprint]
        );
        const existing = existingRes.rows[0];

        if (!existing) {
          const insRes = await client.query(
            `INSERT INTO incidents (
              fingerprint, alertname, status, severity, summary, description,
              labels, annotations, first_seen_at, last_seen_at,
              application_id, owner_user_id, incident_source
            ) VALUES ($1, $2, 'firing', $3, $4, $5, $6, $7, $8, $8, $9, $10, 'application_monitor')
            RETURNING *`,
            [
              fingerprint,
              failureType,
              severity,
              summary,
              annotations.description,
              JSON.stringify(labels),
              JSON.stringify(annotations),
              checkedAt,
              app.id,
              app.owner_user_id,
            ]
          );
          affectedIncident = insRes.rows[0];
          incidentAction = 'created';

          await client.query(
            `INSERT INTO incident_events (
              incident_id, event_type, summary, details, created_at
            ) VALUES ($1, 'firing', $2, $3, $4)`,
            [
              affectedIncident.id,
              `Monitor detected ${failureType}: ${checkResult.errorMessage || 'Check failed'}`,
              JSON.stringify({
                application_id: app.id,
                check_id: savedCheck.id,
                status_code: checkResult.statusCode,
                response_time_ms: checkResult.responseTimeMs,
                consecutive_failures: newConsecutiveFailures,
              }),
              checkedAt,
            ]
          );
        } else if (existing.status === 'resolved') {
          const reopenRes = await client.query(
            `UPDATE incidents
             SET status = 'firing',
                 resolved_at = NULL,
                 severity = $1,
                 summary = $2,
                 description = $3,
                 labels = $4,
                 annotations = $5,
                 last_seen_at = $6,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $7
             RETURNING *`,
            [
              severity,
              summary,
              annotations.description,
              JSON.stringify(labels),
              JSON.stringify(annotations),
              checkedAt,
              existing.id,
            ]
          );
          affectedIncident = reopenRes.rows[0];
          incidentAction = 'reopened';

          await client.query(
            `INSERT INTO incident_events (
              incident_id, event_type, summary, details, created_at
            ) VALUES ($1, 'reopened', $2, $3, $4)`,
            [
              existing.id,
              `Failure recurred after resolution: ${checkResult.errorMessage || failureType}`,
              JSON.stringify({
                application_id: app.id,
                check_id: savedCheck.id,
                status_code: checkResult.statusCode,
                response_time_ms: checkResult.responseTimeMs,
              }),
              checkedAt,
            ]
          );
        } else {
          // Deduplicated update: preserve 'firing' or 'acknowledged' status
          const updRes = await client.query(
            `UPDATE incidents
             SET last_seen_at = GREATEST(last_seen_at, $1),
                 severity = $2,
                 summary = $3,
                 description = $4,
                 labels = $5,
                 annotations = $6,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $7
             RETURNING *`,
            [
              checkedAt,
              severity,
              summary,
              annotations.description,
              JSON.stringify(labels),
              JSON.stringify(annotations),
              existing.id,
            ]
          );
          affectedIncident = updRes.rows[0];
          incidentAction = 'deduplicated';
        }
      }
    }

    const updatedAppRes = await client.query(
      `UPDATE monitored_applications
       SET current_state = $1,
           last_checked_at = $2,
           next_check_at = $3,
           last_status_code = $4,
           last_response_time_ms = $5,
           last_failure_type = $6,
           last_failure_message = $7,
           last_observed_failure_at = $8,
           consecutive_failures = $9,
           consecutive_successes = $10,
           is_demo_mode = $11,
           demo_expires_at = $12,
           check_interval_minutes = $13,
           lease_owner = NULL,
           lease_expires_at = NULL,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $14
       RETURNING *`,
      [
        app.is_enabled ? newState : 'paused',
        checkedAt,
        nextCheckAt,
        checkResult.statusCode ?? null,
        checkResult.responseTimeMs ?? null,
        isHealthy ? (app.last_failure_type ?? null) : (checkResult.failureType ?? null),
        isHealthy ? (app.last_failure_message ?? null) : (checkResult.errorMessage ?? null),
        lastObservedFailureAt,
        newConsecutiveFailures,
        newConsecutiveSuccesses,
        activeDemoMode,
        activeDemoExpiresAt,
        intervalMin,
        app.id,
      ]
    );

    if (!dailyCountAlreadyReserved) {
      await client.query(
        `INSERT INTO monitoring_scheduler_state (id, enabled, daily_checks_date, daily_checks_count)
         VALUES ('default', TRUE, CURRENT_DATE, 1)
         ON CONFLICT (id) DO UPDATE
         SET daily_checks_count = CASE
               WHEN monitoring_scheduler_state.daily_checks_date = CURRENT_DATE
               THEN monitoring_scheduler_state.daily_checks_count + 1
               ELSE 1
             END,
             daily_checks_date = CURRENT_DATE,
             updated_at = CURRENT_TIMESTAMP`
      );
    }

    await client.query('COMMIT');

    return {
      application: updatedAppRes.rows[0],
      check: savedCheck,
      incidentAction,
      incident: affectedIncident,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Initialize or read the singleton scheduler state row and compute today's check count
 * directly inside PostgreSQL to avoid Node timezone conversion drift.
 */
async function getOrInitDailyQuotaState(client) {
  const stateRes = await client.query(
    `INSERT INTO monitoring_scheduler_state (id, enabled, daily_checks_date, daily_checks_count)
     VALUES ('default', TRUE, CURRENT_DATE, 0)
     ON CONFLICT (id) DO UPDATE SET updated_at = CURRENT_TIMESTAMP
     RETURNING *, (daily_checks_date = CURRENT_DATE) AS is_same_day`
  );
  const stateRow = stateRes.rows[0];
  const usedToday = stateRow.is_same_day ? Number(stateRow.daily_checks_count || 0) : 0;
  return { stateRow, usedToday };
}

/**
 * Atomically claim an on-demand manual check slot with concurrency lease, cooldown & daily cap checks.
 * Prevents parallel Check Now requests from bypassing rate or daily quota limits.
 */
async function runManualCheckForApp(app, requestOverrides = {}) {
  const leaseId = `manual-${crypto.randomBytes(6).toString('hex')}`;
  const client = await pool.connect();
  let lockedApp = null;

  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('monitoring_daily_quota'))");

    const appRes = await client.query(
      'SELECT * FROM monitored_applications WHERE id = $1 FOR UPDATE',
      [app.id]
    );
    if (appRes.rows.length === 0) {
      const err = new Error('Application not found');
      err.statusCode = 404;
      throw err;
    }
    lockedApp = appRes.rows[0];

    if (!lockedApp.ownership_verified) {
      const err = new Error('Application ownership must be verified before running monitoring checks');
      err.statusCode = 403;
      throw err;
    }

    if (lockedApp.lease_expires_at && new Date(lockedApp.lease_expires_at).getTime() > Date.now()) {
      const err = new Error('A monitoring check is already in progress for this application');
      err.statusCode = 409;
      throw err;
    }

    if (lockedApp.last_checked_at && MANUAL_CHECK_COOLDOWN_SECONDS > 0) {
      const elapsedSec = Math.floor((Date.now() - new Date(lockedApp.last_checked_at).getTime()) / 1000);
      if (elapsedSec < MANUAL_CHECK_COOLDOWN_SECONDS) {
        const err = new Error(
          `Rate limit: please wait ${MANUAL_CHECK_COOLDOWN_SECONDS - elapsedSec}s before checking this application again`
        );
        err.statusCode = 429;
        err.retryAfterSeconds = MANUAL_CHECK_COOLDOWN_SECONDS - elapsedSec;
        throw err;
      }
    }

    const { usedToday } = await getOrInitDailyQuotaState(client);

    if (usedToday >= MAX_DAILY_CHECKS) {
      const err = new Error(`Daily global check cap (${MAX_DAILY_CHECKS}) reached for this deployment`);
      err.statusCode = 429;
      throw err;
    }

    await client.query(
      `UPDATE monitored_applications
       SET lease_owner = $1,
           lease_expires_at = NOW() + INTERVAL '30 seconds'
       WHERE id = $2`,
      [leaseId, lockedApp.id]
    );

    await client.query(
      `UPDATE monitoring_scheduler_state
       SET daily_checks_date = CURRENT_DATE,
           daily_checks_count = $1,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = 'default'`,
      [usedToday + 1]
    );

    await client.query('COMMIT');
  } catch (txErr) {
    await client.query('ROLLBACK').catch(() => {});
    throw txErr;
  } finally {
    client.release();
  }

  try {
    const probeResult = await httpMonitor.performHttpCheck(lockedApp, requestOverrides);
    return await recordCheckAndEvaluateIncident(lockedApp.id, probeResult, 'manual', {
      dailyCountAlreadyReserved: true,
    });
  } catch (err) {
    await pool
      .query(
        'UPDATE monitored_applications SET lease_owner = NULL, lease_expires_at = NULL WHERE id = $1 AND lease_owner = $2',
        [lockedApp.id, leaseId]
      )
      .catch(() => {});
    throw err;
  }
}

/**
 * Claim and execute due verified/enabled applications concurrently within a hard overall deadline.
 * Protected by database row leases (FOR UPDATE SKIP LOCKED + TTL), atomic daily quota reservation,
 * bounded batch size, and 7-day history cleanup.
 */
async function executeScheduledRun(requestOverrides = {}) {
  const runId = `cron-${crypto.randomBytes(6).toString('hex')}`;
  const startedAt = new Date();
  const hardDeadlineMs = Number(requestOverrides.schedulerDeadlineMs) || SCHEDULER_RUN_DEADLINE_MS;
  const deadlineAtMs = startedAt.getTime() + hardDeadlineMs;

  if (!isMonitoringGloballyEnabled()) {
    await pool.query(
      `UPDATE monitoring_scheduler_state
       SET last_run_started_at = $1,
           last_run_completed_at = NOW(),
           last_run_status = 'disabled',
           last_run_checked_count = 0,
           last_run_error = NULL,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = 'default'`,
      [startedAt]
    );
    return { status: 'disabled', checked: 0, results: [] };
  }

  const client = await pool.connect();
  let claimedApps = [];
  let globalDisabled = false;
  let dailyLimitHit = false;

  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('monitoring_daily_quota'))");

    const { stateRow, usedToday } = await getOrInitDailyQuotaState(client);

    if (stateRow.enabled === false) {
      globalDisabled = true;
      await client.query('COMMIT');
    } else {
      const remainingDaily = Math.max(0, MAX_DAILY_CHECKS - usedToday);

      if (remainingDaily <= 0) {
        dailyLimitHit = true;
        await client.query(
          `UPDATE monitoring_scheduler_state
           SET last_run_started_at = $1,
               last_run_completed_at = NOW(),
               last_run_status = 'daily_limit_reached',
               last_run_checked_count = 0,
               last_run_error = NULL,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = 'default'`,
          [startedAt]
        );
        await client.query('COMMIT');
      } else {
        // Expire any stale temporary demo mode BEFORE claiming due apps
        await client.query(
          `UPDATE monitored_applications
           SET is_demo_mode = FALSE,
               demo_expires_at = NULL,
               check_interval_minutes = GREATEST($1::INTEGER, $2::INTEGER),
               updated_at = CURRENT_TIMESTAMP
           WHERE is_demo_mode = TRUE
             AND demo_expires_at IS NOT NULL
             AND demo_expires_at <= NOW()`,
          [MIN_NORMAL_INTERVAL_MINUTES, DEFAULT_CHECK_INTERVAL_MINUTES]
        );

        const batchLimit = Math.min(MAX_CHECKS_PER_RUN, remainingDaily);
        const claimRes = await client.query(
          `WITH due AS (
             SELECT id
             FROM monitored_applications
             WHERE ownership_verified = TRUE
               AND is_enabled = TRUE
               AND (next_check_at IS NULL OR next_check_at <= NOW())
               AND (lease_expires_at IS NULL OR lease_expires_at < NOW())
             ORDER BY COALESCE(next_check_at, created_at) ASC
             LIMIT $1
             FOR UPDATE SKIP LOCKED
           )
           UPDATE monitored_applications ma
           SET lease_owner = $2,
               lease_expires_at = NOW() + INTERVAL '90 seconds'
           FROM due
           WHERE ma.id = due.id
           RETURNING ma.*`,
          [batchLimit, runId]
        );
        claimedApps = claimRes.rows;

        await client.query(
          `UPDATE monitoring_scheduler_state
           SET last_run_started_at = $1,
               last_run_status = 'running',
               daily_checks_date = CURRENT_DATE,
               daily_checks_count = $2,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = 'default'`,
          [startedAt, usedToday + claimedApps.length]
        );
        await client.query('COMMIT');
      }
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    await pool.query(
      `UPDATE monitoring_scheduler_state
       SET last_run_completed_at = NOW(),
           last_run_status = 'error',
           last_run_error = $1,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = 'default'`,
      [err.message]
    );
    throw err;
  } finally {
    client.release();
  }

  if (globalDisabled) {
    return { status: 'disabled', checked: 0, results: [] };
  }
  if (dailyLimitHit) {
    return { status: 'daily_limit_reached', checked: 0, results: [] };
  }

  // Execute claimed checks concurrently within the remaining overall scheduler deadline
  const executeSingleAppWithBudget = async (app) => {
    const remainingBudgetMs = deadlineAtMs - Date.now();
    if (remainingBudgetMs <= 500) {
      await pool
        .query(
          'UPDATE monitored_applications SET lease_owner = NULL, lease_expires_at = NULL WHERE id = $1 AND lease_owner = $2',
          [app.id, runId]
        )
        .catch(() => {});
      return {
        application_id: app.id,
        name: app.name,
        skipped: true,
        reason: 'scheduler_deadline_reached',
      };
    }

    try {
      const probeTimeoutBudget = Math.min(7000, Math.max(1500, remainingBudgetMs - 500));
      const probeResult = await httpMonitor.performHttpCheck(app, {
        totalTimeoutMs: probeTimeoutBudget,
        ...requestOverrides,
      });
      const outcome = await recordCheckAndEvaluateIncident(app.id, probeResult, 'scheduler', {
        dailyCountAlreadyReserved: true,
      });
      return {
        application_id: app.id,
        name: app.name,
        success: probeResult.success,
        status_code: probeResult.statusCode,
        response_time_ms: probeResult.responseTimeMs,
        failure_type: probeResult.failureType,
        incident_action: outcome?.incidentAction || 'none',
      };
    } catch (appErr) {
      await pool
        .query(
          'UPDATE monitored_applications SET lease_owner = NULL, lease_expires_at = NULL WHERE id = $1 AND lease_owner = $2',
          [app.id, runId]
        )
        .catch(() => {});
      return {
        application_id: app.id,
        name: app.name,
        error: appErr.message,
      };
    }
  };

  let deadlineTimer = null;
  const deadlinePromise = new Promise((resolve) => {
    deadlineTimer = setTimeout(() => resolve('DEADLINE_EXCEEDED'), Math.max(50, deadlineAtMs - Date.now()));
  });

  const batchPromise = Promise.all(claimedApps.map((app) => executeSingleAppWithBudget(app)));
  const raceOutcome = await Promise.race([batchPromise, deadlinePromise]);
  if (deadlineTimer) clearTimeout(deadlineTimer);

  const raceResults = Array.isArray(raceOutcome) ? raceOutcome : [];
  const deadlineExceeded =
    raceOutcome === 'DEADLINE_EXCEEDED' ||
    raceResults.some((r) => r && r.reason === 'scheduler_deadline_reached');
  const results = deadlineExceeded ? raceResults.filter((r) => r && !r.skipped) : raceResults;

  if (deadlineExceeded && claimedApps.length > 0) {
    // Release leases cleanly on deadline interruption without creating false failure incidents
    await pool
      .query(
        'UPDATE monitored_applications SET lease_owner = NULL, lease_expires_at = NULL WHERE lease_owner = $1',
        [runId]
      )
      .catch(() => {});
  }

  // Enforce 7-day monitoring history retention cleanly
  await pool.query(
    `DELETE FROM monitoring_checks
     WHERE checked_at < NOW() - ($1 || ' days')::INTERVAL`,
    [String(HISTORY_RETENTION_DAYS)]
  );

  await pool.query(
    `UPDATE monitoring_scheduler_state
     SET last_run_completed_at = NOW(),
         last_run_status = $1,
         last_run_checked_count = $2,
         last_run_error = NULL,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = 'default'`,
    [deadlineExceeded ? 'deadline_reached' : 'completed', results.length]
  );

  return {
    status: deadlineExceeded ? 'deadline_reached' : 'completed',
    run_id: runId,
    checked: results.length,
    results,
  };
}

module.exports = {
  MAX_APPS_PER_USER,
  MAX_GLOBAL_APPS,
  DEFAULT_CHECK_INTERVAL_MINUTES,
  MIN_NORMAL_INTERVAL_MINUTES,
  MAX_INTERVAL_MINUTES,
  MANUAL_CHECK_COOLDOWN_SECONDS,
  MAX_CHECKS_PER_RUN,
  MAX_DAILY_CHECKS,
  SCHEDULER_RUN_DEADLINE_MS,
  DEMO_MODE_TTL_HOURS,
  HISTORY_RETENTION_DAYS,
  APPROVED_DEMO_ORIGIN,
  APPROVED_DEMO_PATH,
  isMonitoringGloballyEnabled,
  isApprovedDemoTarget,
  enrichApplicationState,
  recordCheckAndEvaluateIncident,
  runManualCheckForApp,
  executeScheduledRun,
};
