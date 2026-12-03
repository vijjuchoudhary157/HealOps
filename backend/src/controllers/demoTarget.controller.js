const { pool } = require('../db');
const { safeTokenCompare } = require('../config/security');

/**
 * Isolated public health endpoint for controlled demonstration.
 * Genuinely returns HTTP 200 (normal) or HTTP 503 (deliberately induced failure)
 * without affecting HealOps's real /health or /ready endpoints.
 * GET /api/demo-target/health
 */
const getDemoTargetHealth = async (req, res, next) => {
  try {
    const result = await pool.query("SELECT * FROM demo_target_state WHERE id = 'default'");
    const row = result.rows[0];
    const code = row?.simulated_status_code === 503 ? 503 : 200;

    if (code === 503) {
      return res.status(503).json({
        status: 'degraded',
        service: 'healops-controlled-demo-target',
        simulated_failure: true,
        reason: row.failure_reason || 'Deliberately induced HTTP 503 failure for controlled demonstration',
        timestamp: new Date().toISOString(),
      });
    }

    return res.status(200).json({
      status: 'healthy',
      service: 'healops-controlled-demo-target',
      simulated_failure: false,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Authenticated view of the current controlled demo state (non-secret).
 * GET /api/demo-target/status
 */
const getDemoTargetStatus = async (req, res, next) => {
  try {
    const result = await pool.query("SELECT * FROM demo_target_state WHERE id = 'default'");
    const row = result.rows[0] || { simulated_status_code: 200, updated_at: null };
    res.json({
      simulated_status_code: row.simulated_status_code,
      failure_reason: row.failure_reason || null,
      has_published_verification_token: Boolean(row.verification_token),
      updated_by: row.updated_by || null,
      updated_at: row.updated_at || null,
      control_configured: Boolean((process.env.DEMO_CONTROL_SECRET || '').trim()),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Authenticated & restricted control endpoint to switch the isolated demo endpoint
 * between HTTP 200 and HTTP 503, or publish its verification token safely.
 * POST /api/demo-target/control
 */
const controlDemoTarget = async (req, res, next) => {
  try {
    const expectedSecret = (process.env.DEMO_CONTROL_SECRET || '').trim();
    if (!expectedSecret) {
      return res.status(503).json({
        error: { message: 'Demo control secret is not configured on this server', status: 503 },
      });
    }

    const headerSecret = req.headers['x-demo-control-secret'];
    if (!headerSecret || typeof headerSecret !== 'string' || !safeTokenCompare(headerSecret.trim(), expectedSecret)) {
      return res.status(403).json({
        error: { message: 'Forbidden: Invalid or missing X-Demo-Control-Secret header', status: 403 },
      });
    }

    const { status_code, reason, verification_token } = req.body || {};
    const updates = [];
    const params = [];

    if (status_code !== undefined) {
      const code = Number(status_code);
      if (code !== 200 && code !== 503) {
        return res.status(400).json({
          error: { message: 'status_code must be 200 or 503', status: 400 },
        });
      }
      params.push(code);
      updates.push(`simulated_status_code = $${params.length}`);

      params.push(
        code === 503
          ? String(reason || 'Deliberately induced HTTP 503 failure in controlled test endpoint')
          : null
      );
      updates.push(`failure_reason = $${params.length}`);
    }

    if (verification_token !== undefined) {
      const tok = verification_token ? String(verification_token).trim() : null;
      if (tok && !/^healops-verify-[a-f0-9]{32}$/.test(tok)) {
        return res.status(400).json({
          error: { message: 'Invalid verification token format', status: 400 },
        });
      }
      params.push(tok);
      updates.push(`verification_token = $${params.length}`);
    }

    if (updates.length === 0) {
      return res.status(400).json({
        error: { message: 'Provide status_code (200 or 503) or verification_token', status: 400 },
      });
    }

    const actor = req.user?.email || `user-${req.user?.id || 'operator'}`;
    params.push(actor);
    updates.push(`updated_by = $${params.length}`);
    updates.push('updated_at = CURRENT_TIMESTAMP');

    const updRes = await pool.query(
      `UPDATE demo_target_state SET ${updates.join(', ')} WHERE id = 'default' RETURNING *`,
      params
    );

    res.json({
      message: `Controlled demo target updated cleanly`,
      state: {
        simulated_status_code: updRes.rows[0].simulated_status_code,
        failure_reason: updRes.rows[0].failure_reason,
        has_published_verification_token: Boolean(updRes.rows[0].verification_token),
        updated_at: updRes.rows[0].updated_at,
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Serve published verification token over HTTPS for controlled demo verification.
 * GET /.well-known/healops-verification.txt
 */
const getWellKnownVerification = async (req, res, next) => {
  try {
    const envToken = (process.env.DEMO_VERIFICATION_TOKEN || '').trim();
    const result = await pool.query("SELECT verification_token FROM demo_target_state WHERE id = 'default'");
    const dbToken = result.rows[0]?.verification_token || '';
    const tokens = [dbToken, envToken].filter(Boolean);

    if (tokens.length === 0) {
      return res.status(404).type('text/plain').send('No verification token configured');
    }

    return res.status(200).type('text/plain').send(tokens.join('\n'));
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getDemoTargetHealth,
  getDemoTargetStatus,
  controlDemoTarget,
  getWellKnownVerification,
};
