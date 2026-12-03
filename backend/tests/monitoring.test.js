const { EventEmitter } = require('events');
const request = require('supertest');
const app = require('../src/app');
const { pool } = require('../src/db');
const {
  BASE_TABLES_SQL,
  createTables,
  dropTables,
  ensureInitialized,
  resetInitState,
  REQUIRED_TABLES,
} = require('../src/db/init');
const ssrfGuard = require('../src/services/ssrfGuard.service');
const httpMonitor = require('../src/services/httpMonitor.service');
const monitoringEngine = require('../src/services/monitoringEngine.service');

function makeFakeHttpsModule({ statusCode = 200, body = '', headers = {}, errorToEmit = null, delayMs = 10, onRequest = null }) {
  return {
    request: (options, cb) => {
      if (onRequest) onRequest(options);
      const req = new EventEmitter();
      req.end = () => {
        const fakeSocket = new EventEmitter();
        fakeSocket.connecting = false;
        fakeSocket.remoteAddress = '93.184.216.34';
        fakeSocket.authorized = true;
        fakeSocket.setTimeout = () => {};
        req.emit('socket', fakeSocket);
        fakeSocket.emit('secureConnect');

        req.destroy = (err) => {
          if (err) {
            process.nextTick(() => req.emit('error', err));
          }
        };

        setTimeout(() => {
          if (errorToEmit) {
            req.emit('error', errorToEmit);
            return;
          }
          const res = new EventEmitter();
          res.statusCode = statusCode;
          res.headers = headers;
          res.socket = fakeSocket;
          res.destroy = () => {};
          cb(res);
          process.nextTick(() => {
            if (body) res.emit('data', Buffer.from(body));
            res.emit('end');
          });
        }, delayMs);
      };
      return req;
    },
  };
}

describe('Phase 13 Application Monitoring MVP', () => {
  const origEnv = { ...process.env };
  const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];

  beforeAll(async () => {
    if (process.env.NODE_ENV !== 'test') {
      throw new Error('Tests must be run with NODE_ENV=test');
    }
    process.env.MONITORING_CRON_SECRET = 'test_monitoring_cron_secret_123456';
    process.env.DEMO_CONTROL_SECRET = 'test_demo_control_secret_123456';
    process.env.MONITORING_ENABLED = 'true';
    await dropTables();
    await createTables();
  });

  afterAll(async () => {
    process.env = { ...origEnv };
    await dropTables();
    await pool.end();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.env.MONITORING_CRON_SECRET = 'test_monitoring_cron_secret_123456';
    process.env.DEMO_CONTROL_SECRET = 'test_demo_control_secret_123456';
    process.env.MONITORING_ENABLED = 'true';
  });

  describe('Checkpoint 3: Explicit Additive Migration from Legacy 6-Table Schema', () => {
    it('upgrades an existing 6-table schema concurrently without losing existing data', async () => {
      await dropTables();
      await pool.query(BASE_TABLES_SQL);
      resetInitState();

      // Seed legacy rows in all original tables
      const userRes = await pool.query(
        "INSERT INTO users (email, password_hash) VALUES ('legacy@healops.dev', 'hash123') RETURNING id"
      );
      const legacyUserId = userRes.rows[0].id;
      await pool.query(
        "INSERT INTO tasks (title, description, priority, status, user_id) VALUES ('Legacy Task', 'Must survive migration', 'high', 'pending', $1)",
        [legacyUserId]
      );
      const incRes = await pool.query(
        "INSERT INTO incidents (fingerprint, alertname, status, severity, summary) VALUES ('fp-legacy-k8s-1', 'HighCPUThrottling', 'firing', 'warning', 'Legacy K8s alert') RETURNING id"
      );
      const legacyIncId = incRes.rows[0].id;
      await pool.query(
        "INSERT INTO incident_events (incident_id, event_type, summary) VALUES ($1, 'firing', 'Legacy firing event')",
        [legacyIncId]
      );
      await pool.query(
        `INSERT INTO incident_analyses (incident_id, analysis_type, provider, probable_root_cause, explanation, confidence)
         VALUES ($1, 'rule-based', 'rule-based-engine', 'Legacy vector', 'Legacy explanation', 'low (40%)')`,
        [legacyIncId]
      );

      // Simulate concurrent serverless cold-start calls hitting ensureInitialized simultaneously
      await Promise.all([ensureInitialized(), ensureInitialized(), ensureInitialized()]);

      const tblRes = await pool.query(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
        [REQUIRED_TABLES]
      );
      expect(tblRes.rows.map((r) => r.table_name).sort()).toEqual([...REQUIRED_TABLES].sort());

      const migRes = await pool.query('SELECT version, name FROM schema_migrations ORDER BY version ASC');
      expect(migRes.rows.length).toBeGreaterThanOrEqual(1);
      expect(migRes.rows[0].version).toBe(1);

      // Verify legacy data completely intact
      const checkUser = await pool.query('SELECT * FROM users WHERE id = $1', [legacyUserId]);
      expect(checkUser.rows.length).toBe(1);
      const checkTasks = await pool.query('SELECT * FROM tasks WHERE user_id = $1', [legacyUserId]);
      expect(checkTasks.rows[0].title).toBe('Legacy Task');
      const checkInc = await pool.query('SELECT * FROM incidents WHERE id = $1', [legacyIncId]);
      expect(checkInc.rows[0].application_id).toBeNull();
      expect(checkInc.rows[0].owner_user_id).toBeNull();
      expect(checkInc.rows[0].incident_source).toBe('alertmanager');

      // Re-run migration for idempotency check
      const { runMigration } = require('../src/db/migrate');
      const appliedAgain = await runMigration();
      expect(appliedAgain).toEqual([]);
    });
  });

  describe('Checkpoint 5: SSRF Guard, IPv4/IPv6/Mapped CIDRs, DNS Rebinding, Redirects & TLS', () => {
    it('blocks unsafe protocols, credentials, non-443 ports, and localhost/private/metadata IPs', () => {
      const unsafeUrls = [
        'http://example.com',
        'ftp://example.com/file',
        'https://user:pass@example.com/health',
        'https://example.com:8443/health',
        'https://localhost/health',
        'https://api.localhost/health',
        'https://metadata.google.internal/computeMetadata/v1/',
        'https://127.0.0.1/health',
        'https://10.20.30.40/health',
        'https://172.16.5.4/health',
        'https://192.168.1.1/health',
        'https://169.254.169.254/latest/meta-data/',
        'https://0.0.0.0/health',
        'https://100.64.1.5/health',
        'https://224.0.0.1/health',
        'https://[::1]/health',
        'https://[::]/health',
        'https://[fc00::1]/health',
        'https://[fd12:3456:789a::1]/health',
        'https://[fe80::1]/health',
        'https://[ff02::1]/health',
        'https://[::ffff:127.0.0.1]/health',
        'https://[::ffff:169.254.169.254]/health',
        'https://[::ffff:7f00:1]/health',
        'https://[64:ff9b::10.0.0.1]/health',
      ];

      for (const badUrl of unsafeUrls) {
        expect(() => ssrfGuard.validateTargetUrlSyntax(badUrl)).toThrow();
      }

      // Public HTTPS on implicit or explicit 443 is permitted syntactically
      expect(ssrfGuard.validateTargetUrlSyntax('https://example.com/health').origin).toBe('https://example.com');
      expect(ssrfGuard.validateTargetUrlSyntax('https://example.com:443/health').origin).toBe('https://example.com');
    });

    it('rejects DNS responses containing any private/loopback IP (DNS rebinding multi-record defense)', async () => {
      await expect(
        ssrfGuard.resolveAndValidateHost('rebind.example.com', async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '127.0.0.1', family: 4 },
        ])
      ).rejects.toThrow(/blocked\/private/i);

      await expect(
        ssrfGuard.resolveAndValidateHost('imds-v6.example.com', async () => [
          { address: '::ffff:169.254.169.254', family: 6 },
        ])
      ).rejects.toThrow(/blocked\/private/i);
    });

    it('pins DNS resolution once, verifies TLS, never sends auth headers, and never follows redirects', async () => {
      let lookupCalls = 0;
      const singleShotDns = async () => {
        lookupCalls += 1;
        if (lookupCalls > 1) return [{ address: '127.0.0.1', family: 4 }];
        return [{ address: '93.184.216.34', family: 4 }];
      };

      let capturedOptions = null;
      const fakeHttps = makeFakeHttpsModule({
        statusCode: 302,
        headers: { location: 'https://169.254.169.254/latest/meta-data/' },
        onRequest: (opts) => {
          capturedOptions = opts;
        },
      });

      const appStub = {
        target_url: 'https://public-app.example.com/health',
        expected_status: 200,
        response_time_threshold_ms: 2000,
      };

      const checkRes = await httpMonitor.performHttpCheck(appStub, {
        dnsLookupFn: singleShotDns,
        httpsModule: fakeHttps,
      });

      // DNS was resolved exactly once before connecting; custom lookup returns validated IP
      expect(lookupCalls).toBe(1);
      expect(capturedOptions.rejectUnauthorized).toBe(true);
      expect(capturedOptions.servername).toBe('public-app.example.com');
      expect(capturedOptions.headers.Authorization).toBeUndefined();

      await new Promise((resolve) => {
        capturedOptions.lookup('public-app.example.com', { all: true }, (err, list) => {
          expect(err).toBeNull();
          expect(list).toEqual([{ address: '93.184.216.34', family: 4 }]);
          resolve();
        });
      });

      // Redirect 302 is NOT followed; reported honestly as UnexpectedHTTPStatus
      expect(checkRes.success).toBe(false);
      expect(checkRes.statusCode).toBe(302);
      expect(checkRes.failureType).toBe('UnexpectedHTTPStatus');
      expect(checkRes.errorMessage).toMatch(/redirects are disabled/i);
    });

    it('classifies DNS, TLS, timeout, HTTP 5xx, and slow response checks accurately', async () => {
      const baseApp = {
        target_url: 'https://status.example.com/health',
        expected_status: 200,
        response_time_threshold_ms: 100,
      };

      // DNS failure
      const dnsFail = await httpMonitor.performHttpCheck(baseApp, {
        dnsLookupFn: async () => {
          const e = new Error('getaddrinfo ENOTFOUND status.example.com');
          e.code = 'ENOTFOUND';
          throw e;
        },
      });
      expect(dnsFail.failureType).toBe('DNSResolutionFailure');

      // TLS validation failure
      const tlsErr = new Error('certificate has expired');
      tlsErr.code = 'CERT_HAS_EXPIRED';
      const tlsFail = await httpMonitor.performHttpCheck(baseApp, {
        dnsLookupFn: publicDns,
        httpsModule: makeFakeHttpsModule({ errorToEmit: tlsErr }),
      });
      expect(tlsFail.failureType).toBe('TLSValidationFailure');
      expect(tlsFail.tlsAuthorized).toBe(false);

      // Slow response (HTTP 200 above 100ms threshold) -> HighResponseTime (degraded)
      const slowRes = await httpMonitor.performHttpCheck(baseApp, {
        dnsLookupFn: publicDns,
        httpsModule: makeFakeHttpsModule({ statusCode: 200, delayMs: 140 }),
      });
      expect(slowRes.success).toBe(true);
      expect(slowRes.degraded).toBe(true);
      expect(slowRes.failureType).toBe('HighResponseTime');

      // HTTP 503 -> HTTPServerError
      const serverErr = await httpMonitor.performHttpCheck(baseApp, {
        dnsLookupFn: publicDns,
        httpsModule: makeFakeHttpsModule({ statusCode: 503, delayMs: 5 }),
      });
      expect(serverErr.success).toBe(false);
      expect(serverErr.statusCode).toBe(503);
      expect(serverErr.failureType).toBe('HTTPServerError');
    });
  });

  describe('Checkpoints 4, 6, 7, 8, 9, 12: Isolation, Thresholds, Recovery, Scheduler & Demo Flow', () => {
    let userAToken = '';
    let userBToken = '';
    let appAId = null;
    let privateIncidentId = null;
    let sharedIncidentId = null;

    beforeAll(async () => {
      const regA = await request(app).post('/api/auth/register').send({
        email: `ownerA-${Date.now()}@healops.dev`,
        password: 'Password123!',
      });
      userAToken = regA.body.token;

      const regB = await request(app).post('/api/auth/register').send({
        email: `ownerB-${Date.now()}@healops.dev`,
        password: 'Password123!',
      });
      userBToken = regB.body.token;

      // Create an unrelated shared Alertmanager incident to confirm strict non-interference
      const whToken = process.env.ALERTMANAGER_WEBHOOK_TOKEN || 'test_webhook_token';
      await request(app)
        .post('/api/incidents/webhook')
        .set('Authorization', `Bearer ${whToken}`)
        .send({
          alerts: [
            {
              status: 'firing',
              fingerprint: `shared-k8s-fp-${Date.now()}`,
              labels: { alertname: 'BackendUnavailable', severity: 'critical' },
              annotations: { summary: 'Unrelated Kubernetes backend incident' },
            },
          ],
        });
      const sharedList = await request(app)
        .get('/api/incidents')
        .set('Authorization', `Bearer ${userAToken}`);
      sharedIncidentId = sharedList.body.incidents.find((i) => i.alertname === 'BackendUnavailable').id;
    });

    it('rejects private/SSRF URLs cleanly on application registration and enforces quotas & intervals', async () => {
      const ssrfRes = await request(app)
        .post('/api/applications')
        .set('Authorization', `Bearer ${userAToken}`)
        .send({ name: 'Internal', target_url: 'http://127.0.0.1:5000/health' });
      expect(ssrfRes.statusCode).toBe(400);

      // Reject 1-minute interval for non-approved domains/paths even if path contains /api/demo-target/
      jest.spyOn(ssrfGuard, 'resolveAndValidateHost').mockImplementation(publicDns);
      for (const spoofedDemoUrl of [
        'https://example.com/health',
        'https://evil.example.com/api/demo-target/health',
        'https://healops-backend-two.vercel.app/api/demo-target/health?extra=1',
      ]) {
        const badIntervalRes = await request(app)
          .post('/api/applications')
          .set('Authorization', `Bearer ${userAToken}`)
          .send({
            name: 'Spoofed Demo Target',
            target_url: spoofedDemoUrl,
            check_interval_minutes: 1,
            is_demo_mode: true,
          });
        expect(badIntervalRes.statusCode).toBe(400);
      }

      // Register approved controlled demo app with 1-minute demo mode & failure threshold = 2
      const createRes = await request(app)
        .post('/api/applications')
        .set('Authorization', `Bearer ${userAToken}`)
        .send({
          name: 'Controlled Demo Endpoint',
          target_url: 'https://healops-backend-two.vercel.app/api/demo-target/health',
          description: 'Phase 13 live controlled failure demo',
          expected_status: 200,
          response_time_threshold_ms: 2000,
          check_interval_minutes: 1,
          consecutive_failure_threshold: 2,
          is_demo_mode: true,
        });

      expect(createRes.statusCode).toBe(201);
      appAId = createRes.body.application.id;
      expect(createRes.body.application.ownership_verified).toBe(false);
      expect(createRes.body.application.current_state).toBe('pending_verification');
      expect(createRes.body.verification_instructions.token).toMatch(/^healops-verify-[a-f0-9]{32}$/);
    });

    it('enforces demo control secret & executes ownership verification via SSRF-guarded well-known check', async () => {
      const appRes = await request(app)
        .get(`/api/applications/${appAId}`)
        .set('Authorization', `Bearer ${userAToken}`);
      const token = appRes.body.application.verification_token;

      // Missing/wrong demo control secret rejected (403)
      const badCtrl = await request(app)
        .post('/api/demo-target/control')
        .set('Authorization', `Bearer ${userAToken}`)
        .set('X-Demo-Control-Secret', 'wrong-secret')
        .send({ status_code: 503 });
      expect(badCtrl.statusCode).toBe(403);

      // Publish verification token via authorized demo control endpoint
      const pubCtrl = await request(app)
        .post('/api/demo-target/control')
        .set('Authorization', `Bearer ${userAToken}`)
        .set('X-Demo-Control-Secret', process.env.DEMO_CONTROL_SECRET)
        .send({ verification_token: token, status_code: 200 });
      expect(pubCtrl.statusCode).toBe(200);

      // Verify well-known route serves token cleanly
      const wkRes = await request(app).get('/.well-known/healops-verification.txt');
      expect(wkRes.statusCode).toBe(200);
      expect(wkRes.text).toContain(token);

      // Verify ownership via real HTTPS client mocked cleanly to route to Express demo endpoint
      jest.spyOn(httpMonitor, 'verifyOriginOwnership').mockResolvedValueOnce({
        verified: true,
        verificationUrl: 'https://healops-backend-two.vercel.app/.well-known/healops-verification.txt',
        statusCode: 200,
        reason: 'Ownership token verified over HTTPS',
      });

      const verifyRes = await request(app)
        .post(`/api/applications/${appAId}/verify`)
        .set('Authorization', `Bearer ${userAToken}`);
      expect(verifyRes.statusCode).toBe(200);
      expect(verifyRes.body.verified).toBe(true);
      expect(verifyRes.body.application.ownership_verified).toBe(true);
      expect(verifyRes.body.application.current_state).toBe('pending_first_check');
    });

    it('detects healthy check, then deliberate HTTP 503 outage, deduplicates, runs monitoring RCA, and auto-resolves on recovery', async () => {
      // Helper to forward performHttpCheck against the live Express /api/demo-target/health handler
      const spyMonitorOnExpress = () =>
        jest.spyOn(httpMonitor, 'performHttpCheck').mockImplementation(async (appRow) => {
          const demoRes = await request(app).get('/api/demo-target/health');
          if (demoRes.statusCode >= 500) {
            return {
              success: false,
              degraded: false,
              statusCode: demoRes.statusCode,
              responseTimeMs: 42,
              resolvedIp: '76.76.21.21',
              tlsAuthorized: true,
              failureType: 'HTTPServerError',
              errorMessage: `Endpoint returned HTTP ${demoRes.statusCode} (expected ${appRow.expected_status})`,
            };
          }
          return {
            success: true,
            degraded: false,
            statusCode: demoRes.statusCode,
            responseTimeMs: 28,
            resolvedIp: '76.76.21.21',
            tlsAuthorized: true,
            failureType: null,
            errorMessage: null,
          };
        });

      const monitorSpy = spyMonitorOnExpress();

      // 1. Healthy check (HTTP 200)
      const check1 = await request(app)
        .post(`/api/applications/${appAId}/check`)
        .set('Authorization', `Bearer ${userAToken}`);
      expect(check1.statusCode).toBe(200);
      expect(check1.body.application.current_state).toBe('healthy');
      expect(check1.body.application.last_status_code).toBe(200);
      expect(check1.body.incident_action).toBe('none');

      // 2. Manual check rate limit enforced (429 within cooldown)
      const rateLimitedRes = await request(app)
        .post(`/api/applications/${appAId}/check`)
        .set('Authorization', `Bearer ${userAToken}`);
      expect(rateLimitedRes.statusCode).toBe(429);

      // 3. Deliberately induce HTTP 503 on controlled demo endpoint
      await request(app)
        .post('/api/demo-target/control')
        .set('Authorization', `Bearer ${userAToken}`)
        .set('X-Demo-Control-Secret', process.env.DEMO_CONTROL_SECRET)
        .send({ status_code: 503, reason: 'Controlled college demo HTTP 503 test' });

      // Bypass manual cooldown timestamp slightly in test DB for immediate consecutive check
      await pool.query("UPDATE monitored_applications SET last_checked_at = NOW() - INTERVAL '30 seconds' WHERE id = $1", [appAId]);

      // Failure #1 (< threshold 2) -> degraded, NO incident yet
      const fail1 = await request(app)
        .post(`/api/applications/${appAId}/check`)
        .set('Authorization', `Bearer ${userAToken}`);
      expect(fail1.statusCode).toBe(200);
      expect(fail1.body.application.current_state).toBe('degraded');
      expect(fail1.body.application.consecutive_failures).toBe(1);
      expect(fail1.body.incident_action).toBe('none');

      // Make app due for scheduler & trigger authenticated POST /api/monitoring/run
      await pool.query("UPDATE monitored_applications SET next_check_at = NOW() - INTERVAL '5 seconds' WHERE id = $1", [appAId]);

      // Scheduler auth checks (401, 403, then 200)
      expect((await request(app).post('/api/monitoring/run')).statusCode).toBe(401);
      expect(
        (await request(app).post('/api/monitoring/run').set('Authorization', 'Bearer wrong-cron-secret')).statusCode
      ).toBe(403);

      const schedRun = await request(app)
        .post('/api/monitoring/run')
        .set('Authorization', `Bearer ${process.env.MONITORING_CRON_SECRET}`)
        .send({ url: 'https://evil-injected-url.example.com' }); // Body URL must be ignored
      expect(schedRun.statusCode).toBe(200);
      expect(schedRun.body.checked).toBe(1);
      expect(schedRun.body.results[0].incident_action).toBe('created');
      expect(schedRun.body.results[0].failure_type).toBe('HTTPServerError');

      // Retrieve private application incident
      const monIncRes = await request(app)
        .get('/api/monitoring/incidents')
        .set('Authorization', `Bearer ${userAToken}`);
      expect(monIncRes.statusCode).toBe(200);
      expect(monIncRes.body.incidents.length).toBe(1);
      privateIncidentId = monIncRes.body.incidents[0].id;
      expect(monIncRes.body.incidents[0].alertname).toBe('HTTPServerError');
      expect(monIncRes.body.incidents[0].application_id).toBe(appAId);

      // Acknowledge private incident and verify consecutive failure #3 preserves 'acknowledged' & deduplicates
      const ackRes = await request(app)
        .patch(`/api/monitoring/incidents/${privateIncidentId}`)
        .set('Authorization', `Bearer ${userAToken}`)
        .send({ status: 'acknowledged' });
      expect(ackRes.statusCode).toBe(200);
      expect(ackRes.body.incident.status).toBe('acknowledged');

      await pool.query("UPDATE monitored_applications SET next_check_at = NOW() - INTERVAL '5 seconds' WHERE id = $1", [appAId]);
      const schedDup = await request(app)
        .post('/api/monitoring/run')
        .set('Authorization', `Bearer ${process.env.MONITORING_CRON_SECRET}`);
      expect(schedDup.body.results[0].incident_action).toBe('deduplicated');

      const afterDup = await request(app)
        .get(`/api/monitoring/incidents/${privateIncidentId}`)
        .set('Authorization', `Bearer ${userAToken}`);
      expect(afterDup.body.incident.status).toBe('acknowledged');

      // Run Evidence-Based Monitoring RCA
      const rcaRes = await request(app)
        .post(`/api/monitoring/incidents/${privateIncidentId}/analyze`)
        .set('Authorization', `Bearer ${userAToken}`);
      expect(rcaRes.statusCode).toBe(201);
      expect(rcaRes.body.analysis.analysis_type).toBe('monitoring-rule-based');
      expect(rcaRes.body.analysis.confidence).toBe('evidence-backed (http probe only)');
      expect(rcaRes.body.analysis.evidence.evidence_classification).toBe('measured_http_monitoring');
      expect(rcaRes.body.analysis.evidence.measured_observations.join(' ')).toMatch(/HTTP 503/);
      expect(rcaRes.body.analysis.evidence.unverified_hypotheses.length).toBeGreaterThan(0);

      // Restore HTTP 200 -> scheduled recovery check auto-resolves ONLY this app incident
      await request(app)
        .post('/api/demo-target/control')
        .set('Authorization', `Bearer ${userAToken}`)
        .set('X-Demo-Control-Secret', process.env.DEMO_CONTROL_SECRET)
        .send({ status_code: 200 });

      await pool.query("UPDATE monitored_applications SET next_check_at = NOW() - INTERVAL '5 seconds' WHERE id = $1", [appAId]);
      const schedRecover = await request(app)
        .post('/api/monitoring/run')
        .set('Authorization', `Bearer ${process.env.MONITORING_CRON_SECRET}`);
      expect(schedRecover.body.results[0].incident_action).toBe('resolved');

      const recoveredDetail = await request(app)
        .get(`/api/monitoring/incidents/${privateIncidentId}`)
        .set('Authorization', `Bearer ${userAToken}`);
      expect(recoveredDetail.body.incident.status).toBe('resolved');
      expect(recoveredDetail.body.timeline.some((e) => e.event_type === 'resolved' && /Automatic recovery/i.test(e.summary))).toBe(true);

      const appAfterRecovery = await request(app)
        .get(`/api/applications/${appAId}`)
        .set('Authorization', `Bearer ${userAToken}`);
      expect(appAfterRecovery.body.application.current_state).toBe('healthy');
      expect(appAfterRecovery.body.application.last_failure_type).toBe('HTTPServerError');
      expect(appAfterRecovery.body.application.last_observed_failure_at).toBeTruthy();

      // Unrelated shared Kubernetes/Alertmanager incident MUST remain firing
      const sharedCheck = await request(app)
        .get(`/api/incidents/${sharedIncidentId}`)
        .set('Authorization', `Bearer ${userAToken}`);
      expect(sharedCheck.statusCode).toBe(200);
      expect(sharedCheck.body.incident.status).toBe('firing');

      monitorSpy.mockRestore();
    });

    it('enforces strict cross-user ownership and shared legacy incident isolation', async () => {
      // User B cannot view, check, pause, delete, or read history of User A's application
      expect((await request(app).get('/api/applications').set('Authorization', `Bearer ${userBToken}`)).body.applications).toEqual([]);
      expect((await request(app).get(`/api/applications/${appAId}`).set('Authorization', `Bearer ${userBToken}`)).statusCode).toBe(404);
      expect((await request(app).post(`/api/applications/${appAId}/check`).set('Authorization', `Bearer ${userBToken}`)).statusCode).toBe(404);
      expect((await request(app).post(`/api/applications/${appAId}/pause`).set('Authorization', `Bearer ${userBToken}`)).statusCode).toBe(404);
      expect((await request(app).delete(`/api/applications/${appAId}`).set('Authorization', `Bearer ${userBToken}`)).statusCode).toBe(404);
      expect((await request(app).get(`/api/applications/${appAId}/checks`).set('Authorization', `Bearer ${userBToken}`)).statusCode).toBe(404);

      // User B cannot view, acknowledge, resolve, or run RCA on User A's private monitoring incident
      expect((await request(app).get('/api/monitoring/incidents').set('Authorization', `Bearer ${userBToken}`)).body.incidents).toEqual([]);
      expect((await request(app).get(`/api/monitoring/incidents/${privateIncidentId}`).set('Authorization', `Bearer ${userBToken}`)).statusCode).toBe(404);
      expect(
        (await request(app).patch(`/api/monitoring/incidents/${privateIncidentId}`).set('Authorization', `Bearer ${userBToken}`).send({ status: 'acknowledged' })).statusCode
      ).toBe(404);
      expect(
        (await request(app).post(`/api/monitoring/incidents/${privateIncidentId}/analyze`).set('Authorization', `Bearer ${userBToken}`)).statusCode
      ).toBe(404);

      // Private monitoring incidents are NEVER leaked via legacy shared routes or remediated via K8s
      const legacyList = await request(app).get('/api/incidents').set('Authorization', `Bearer ${userAToken}`);
      expect(legacyList.body.incidents.some((i) => i.id === privateIncidentId)).toBe(false);
      expect((await request(app).get(`/api/incidents/${privateIncidentId}`).set('Authorization', `Bearer ${userAToken}`)).statusCode).toBe(404);
      expect(
        (await request(app).post(`/api/incidents/${privateIncidentId}/analyze`).set('Authorization', `Bearer ${userAToken}`)).statusCode
      ).toBe(404);
      expect(
        (await request(app).post(`/api/incidents/${privateIncidentId}/remediate`).set('Authorization', `Bearer ${userAToken}`).send({ approved: true })).statusCode
      ).toBe(403);
      expect((await request(app).get('/api/analysis').set('Authorization', `Bearer ${userAToken}`)).body.analyses.some((a) => a.incident_id === privateIncidentId)).toBe(false);

      // Webhook ingestion with appmon- prefix cannot touch private monitoring incidents
      const whToken = process.env.ALERTMANAGER_WEBHOOK_TOKEN || 'test_webhook_token';
      await request(app)
        .post('/api/incidents/webhook')
        .set('Authorization', `Bearer ${whToken}`)
        .send({
          alerts: [{
            status: 'firing',
            fingerprint: `appmon-${appAId}-HTTPServerError`,
            labels: { alertname: 'Spoofed', severity: 'critical' },
          }],
        });
      const stillResolved = await request(app)
        .get(`/api/monitoring/incidents/${privateIncidentId}`)
        .set('Authorization', `Bearer ${userAToken}`);
      expect(stillResolved.body.incident.status).toBe('resolved');
    });

    it('prevents overlapping scheduler runs cleanly and honors global MONITORING_ENABLED=false', async () => {
      await pool.query("UPDATE monitored_applications SET next_check_at = NOW() - INTERVAL '5 seconds' WHERE id = $1", [appAId]);
      const spy = jest.spyOn(httpMonitor, 'performHttpCheck').mockResolvedValue({
        success: true,
        degraded: false,
        statusCode: 200,
        responseTimeMs: 31,
        resolvedIp: '76.76.21.21',
        tlsAuthorized: true,
        failureType: null,
        errorMessage: null,
      });

      const [r1, r2] = await Promise.all([
        monitoringEngine.executeScheduledRun(),
        monitoringEngine.executeScheduledRun(),
      ]);
      // Due to FOR UPDATE SKIP LOCKED + lease, total checked across overlapping runs equals 1
      expect(r1.checked + r2.checked).toBe(1);

      process.env.MONITORING_ENABLED = 'false';
      const disabledRun = await request(app)
        .post('/api/monitoring/run')
        .set('Authorization', `Bearer ${process.env.MONITORING_CRON_SECRET}`);
      expect(disabledRun.statusCode).toBe(200);
      expect(disabledRun.body.status).toBe('disabled');
      expect(disabledRun.body.checked).toBe(0);

      spy.mockRestore();
    });

    it('prevents parallel manual Check Now race bypasses, enforces daily cap & expires temporary demo mode', async () => {
      await pool.query(
        `UPDATE monitored_applications
         SET last_checked_at = NOW() - INTERVAL '60 seconds',
             lease_owner = NULL,
             lease_expires_at = NULL
         WHERE id = $1`,
        [appAId]
      );
      await pool.query("UPDATE monitoring_scheduler_state SET daily_checks_date = CURRENT_DATE, daily_checks_count = 10 WHERE id = 'default'");

      const delayedHealthySpy = jest.spyOn(httpMonitor, 'performHttpCheck').mockImplementation(
        () =>
          new Promise((resolve) =>
            setTimeout(
              () =>
                resolve({
                  success: true,
                  degraded: false,
                  statusCode: 200,
                  responseTimeMs: 25,
                  resolvedIp: '76.76.21.21',
                  tlsAuthorized: true,
                  failureType: null,
                  errorMessage: null,
                }),
              80
            )
          )
      );

      // Fire 4 concurrent Check Now requests simultaneously: only 1 may reserve & run
      const parallelChecks = await Promise.all([
        request(app).post(`/api/applications/${appAId}/check`).set('Authorization', `Bearer ${userAToken}`),
        request(app).post(`/api/applications/${appAId}/check`).set('Authorization', `Bearer ${userAToken}`),
        request(app).post(`/api/applications/${appAId}/check`).set('Authorization', `Bearer ${userAToken}`),
        request(app).post(`/api/applications/${appAId}/check`).set('Authorization', `Bearer ${userAToken}`),
      ]);

      expect(parallelChecks.filter((r) => r.statusCode === 200).length).toBe(1);
      expect(parallelChecks.filter((r) => r.statusCode === 409 || r.statusCode === 429).length).toBe(3);

      const stateAfterParallel = await pool.query("SELECT daily_checks_count FROM monitoring_scheduler_state WHERE id = 'default'");
      expect(stateAfterParallel.rows[0].daily_checks_count).toBe(11);

      // Daily limit (500) blocks checks WITHOUT falsely marking the app down
      await pool.query("UPDATE monitoring_scheduler_state SET daily_checks_date = CURRENT_DATE, daily_checks_count = 500 WHERE id = 'default'");
      await pool.query("UPDATE monitored_applications SET last_checked_at = NOW() - INTERVAL '60 seconds', next_check_at = NOW() - INTERVAL '5 seconds' WHERE id = $1", [appAId]);

      const blockedManual = await request(app)
        .post(`/api/applications/${appAId}/check`)
        .set('Authorization', `Bearer ${userAToken}`);
      expect(blockedManual.statusCode).toBe(429);

      const blockedSched = await request(app)
        .post('/api/monitoring/run')
        .set('Authorization', `Bearer ${process.env.MONITORING_CRON_SECRET}`);
      expect(blockedSched.statusCode).toBe(200);
      expect(blockedSched.body.status).toBe('daily_limit_reached');

      const appStillHealthy = await pool.query('SELECT current_state FROM monitored_applications WHERE id = $1', [appAId]);
      expect(appStillHealthy.rows[0].current_state).toBe('healthy');

      // Reset daily counter & test temporary demo expiry + hard scheduler deadline
      await pool.query("UPDATE monitoring_scheduler_state SET daily_checks_count = 0 WHERE id = 'default'");
      await pool.query(
        "UPDATE monitored_applications SET demo_expires_at = NOW() - INTERVAL '1 minute', next_check_at = NOW() - INTERVAL '5 seconds' WHERE id = $1",
        [appAId]
      );

      delayedHealthySpy.mockRestore();
      const slowSpy = jest.spyOn(httpMonitor, 'performHttpCheck').mockImplementation(
        () => new Promise((resolve) => setTimeout(() => resolve({ success: true, statusCode: 200, responseTimeMs: 400 }), 400))
      );

      const deadlineRun = await monitoringEngine.executeScheduledRun({ schedulerDeadlineMs: 100 });
      expect(deadlineRun.status).toBe('deadline_reached');

      // Lease was released & demo mode automatically expired to 10-minute normal interval, WITHOUT marking app down
      const expiredCheck = await pool.query('SELECT is_demo_mode, check_interval_minutes, current_state, lease_owner FROM monitored_applications WHERE id = $1', [appAId]);
      expect(expiredCheck.rows[0].is_demo_mode).toBe(false);
      expect(expiredCheck.rows[0].check_interval_minutes).toBe(10);
      expect(expiredCheck.rows[0].current_state).toBe('healthy');
      expect(expiredCheck.rows[0].lease_owner).toBeNull();

      // Wait briefly so the slowSpy timeout resolves cleanly before Jest exits
      await new Promise((r) => setTimeout(r, 420));
      slowSpy.mockRestore();
    });
  });
});
