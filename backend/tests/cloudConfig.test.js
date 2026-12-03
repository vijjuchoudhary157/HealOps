const express = require('express');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const {
  isServerlessRuntime,
  isCloudDeployment,
  getDeploymentEnvironment,
  getCloudPlatform,
  parseAllowedOrigins,
  isInviteCodeRequired,
  verifyRegistrationInviteCode,
  validateSecurityConfig,
  getJwtSecret,
} = require('../src/config/security');
const vercelEntryApp = require('../index');
const { buildPoolConfig } = require('../src/db');
const { buildCorsOptions } = require('../src/app');
const errorHandler = require('../src/middleware/error.middleware');
const authenticate = require('../src/middleware/auth.middleware');
const k8sClient = require('../src/services/k8sClient.service');
const { queryPrometheus } = require('../src/services/evidenceCollector.service');

describe('Phase 11B Cloud Compatibility & Security Configuration', () => {
  describe('JWT Security & Consistency', () => {
    const origEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...origEnv };
    });

    it('rejects missing JWT_SECRET in cloud deployment', () => {
      expect(() =>
        validateSecurityConfig({ DEPLOYMENT_ENV: 'cloud', NODE_ENV: 'production' })
      ).toThrow(/Missing mandatory JWT_SECRET/);
    });

    it('rejects missing JWT_SECRET in production mode', () => {
      expect(() =>
        validateSecurityConfig({ NODE_ENV: 'production' })
      ).toThrow(/Missing mandatory JWT_SECRET/);
    });

    it('rejects placeholder JWT_SECRET in cloud deployment', () => {
      expect(() =>
        validateSecurityConfig({
          DEPLOYMENT_ENV: 'cloud',
          NODE_ENV: 'production',
          JWT_SECRET: 'your_jwt_secret_here',
        })
      ).toThrow(/Insecure placeholder JWT_SECRET/);

      expect(() =>
        validateSecurityConfig({
          DEPLOYMENT_ENV: 'cloud',
          JWT_SECRET: 'secret',
        })
      ).toThrow(/Insecure placeholder JWT_SECRET/);
    });

    it('accepts strong JWT_SECRET and strong REGISTRATION_INVITE_CODE in cloud production', () => {
      expect(() =>
        validateSecurityConfig({
          DEPLOYMENT_ENV: 'cloud',
          NODE_ENV: 'production',
          JWT_SECRET: 'a_very_strong_random_jwt_secret_32_chars',
          REGISTRATION_INVITE_CODE: 'strong-invite-code-2026-xyz',
        })
      ).not.toThrow();
    });

    it('rejects missing, placeholder, or short REGISTRATION_INVITE_CODE in cloud mode', () => {
      expect(() =>
        validateSecurityConfig({
          DEPLOYMENT_ENV: 'cloud',
          NODE_ENV: 'production',
          JWT_SECRET: 'a_very_strong_random_jwt_secret_32_chars',
        })
      ).toThrow(/Missing mandatory REGISTRATION_INVITE_CODE/);

      expect(() =>
        validateSecurityConfig({
          DEPLOYMENT_ENV: 'cloud',
          NODE_ENV: 'production',
          JWT_SECRET: 'a_very_strong_random_jwt_secret_32_chars',
          REGISTRATION_INVITE_CODE: 'short',
        })
      ).toThrow(/too short/);

      expect(isInviteCodeRequired({ DEPLOYMENT_ENV: 'cloud' })).toBe(true);
      expect(isInviteCodeRequired({})).toBe(false);
      expect(verifyRegistrationInviteCode(undefined, {}).valid).toBe(true);
      expect(verifyRegistrationInviteCode('wrong', { REGISTRATION_INVITE_CODE: 'secret-invite-1234' }).valid).toBe(false);
      expect(verifyRegistrationInviteCode('secret-invite-1234', { REGISTRATION_INVITE_CODE: 'secret-invite-1234' }).valid).toBe(true);
    });

    it('uses consistent secret for signing and verifying tokens', () => {
      process.env.DEPLOYMENT_ENV = 'cloud';
      process.env.NODE_ENV = 'production';
      process.env.JWT_SECRET = 'consistent_cloud_jwt_secret_value_1234';

      const secret = getJwtSecret();
      const token = jwt.sign({ id: 42, email: 'ops@healops.dev' }, secret, { expiresIn: '1h' });

      const req = { headers: { authorization: `Bearer ${token}` } };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      const next = jest.fn();

      authenticate(req, res, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(req.user.id).toBe(42);
      expect(req.user.email).toBe('ops@healops.dev');
    });
  });

  describe('CORS Policy & Preflight Handling', () => {
    function createCorsTestApp(envOverrides) {
      const testApp = express();
      testApp.use(cors(buildCorsOptions(envOverrides)));
      testApp.get('/ping', (req, res) => res.json({ ok: true }));
      testApp.post('/webhook', (req, res) => res.json({ received: true }));
      testApp.use(errorHandler);
      return testApp;
    }

    it('allows configured Vercel origins (normalizing trailing slashes) and handles preflight OPTIONS', async () => {
      const testApp = createCorsTestApp({
        DEPLOYMENT_ENV: 'cloud',
        CORS_ORIGIN: 'https://healops-ui.vercel.app/, https://preview.vercel.app',
      });

      const allowedRes = await request(testApp)
        .get('/ping')
        .set('Origin', 'https://healops-ui.vercel.app');
      expect(allowedRes.statusCode).toBe(200);
      expect(allowedRes.headers['access-control-allow-origin']).toBe('https://healops-ui.vercel.app');

      const preflightRes = await request(testApp)
        .options('/ping')
        .set('Origin', 'https://preview.vercel.app')
        .set('Access-Control-Request-Method', 'GET');
      expect(preflightRes.statusCode).toBe(204);
      expect(preflightRes.headers['access-control-allow-origin']).toBe('https://preview.vercel.app');
    });

    it('rejects unpermitted origins in cloud deployment with 403', async () => {
      const testApp = createCorsTestApp({
        DEPLOYMENT_ENV: 'cloud',
        CORS_ORIGIN: 'https://healops-ui.vercel.app',
      });

      const deniedRes = await request(testApp)
        .get('/ping')
        .set('Origin', 'https://evil.example.com');
      expect(deniedRes.statusCode).toBe(403);
      expect(deniedRes.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('permits server-to-server requests without an Origin header (e.g. webhooks/probes)', async () => {
      const testApp = createCorsTestApp({
        DEPLOYMENT_ENV: 'cloud',
        CORS_ORIGIN: 'https://healops-ui.vercel.app',
      });

      const s2sRes = await request(testApp).post('/webhook').send({});
      expect(s2sRes.statusCode).toBe(200);
    });

    it('preserves open local CORS when CORS_ORIGIN is unset outside cloud mode', async () => {
      const testApp = createCorsTestApp({});
      const res = await request(testApp)
        .get('/ping')
        .set('Origin', 'http://localhost:5173');
      expect(res.statusCode).toBe(200);
      expect(res.headers['access-control-allow-origin']).toBe('*');
    });

    it('parses comma-separated origins cleanly', () => {
      expect(parseAllowedOrigins({ CORS_ORIGIN: ' https://a.vercel.app/ , https://b.vercel.app ' })).toEqual([
        'https://a.vercel.app',
        'https://b.vercel.app',
      ]);
    });
  });

  describe('PostgreSQL Connection Configuration (No Live DB Required)', () => {
    it('preserves connectionString with sslmode=require without setting rejectUnauthorized: false', () => {
      const cfg = buildPoolConfig('postgres://user:pass@ep-demo.ap-southeast-1.aws.neon.tech/healops?sslmode=require', {});
      expect(cfg.connectionString).toContain('sslmode=require');
      expect(cfg.ssl).toBeUndefined();
    });

    it('supports optional DATABASE_SSL=true with verified TLS (not rejectUnauthorized: false)', () => {
      const cfg = buildPoolConfig('postgres://user:pass@host:5432/db', { DATABASE_SSL: 'true' });
      expect(cfg.ssl).toBe(true);
    });

    it('preserves non-SSL local Docker/Kubernetes URLs when DATABASE_SSL is unset', () => {
      const cfg = buildPoolConfig('postgres://healops:healops_pass@postgres:5432/healops', {});
      expect(cfg.ssl).toBeUndefined();
      expect(cfg.max).toBeUndefined();
    });

    it('applies conservative connection pooling limits in Vercel serverless runtime', () => {
      const cfg = buildPoolConfig('postgres://user:pass@ep-pooler.ap-southeast-1.aws.neon.tech/healops?sslmode=require', {
        VERCEL: '1',
      });
      expect(cfg.max).toBe(3);
      expect(cfg.idleTimeoutMillis).toBe(5000);
      expect(cfg.connectionTimeoutMillis).toBe(10000);
    });
  });

  describe('Cloud Environment & Unavailable Infrastructure Handling', () => {
    const origEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...origEnv };
    });

    it('detects cloud deployment via VERCEL=1, DEPLOYMENT_ENV=cloud, or RENDER=true', () => {
      expect(isServerlessRuntime({ VERCEL: '1' })).toBe(true);
      expect(isServerlessRuntime({})).toBe(false);
      expect(isCloudDeployment({ VERCEL: '1' })).toBe(true);
      expect(isCloudDeployment({ DEPLOYMENT_ENV: 'cloud' })).toBe(true);
      expect(isCloudDeployment({ RENDER: 'true' })).toBe(true);
      expect(isCloudDeployment({ DEPLOYMENT_ENV: 'docker-compose' })).toBe(false);
      expect(getDeploymentEnvironment({ VERCEL: '1' })).toBe('cloud');
      expect(getDeploymentEnvironment({ DEPLOYMENT_ENV: 'cloud' })).toBe('cloud');
      expect(getDeploymentEnvironment({})).toBe('docker-compose');
      expect(getCloudPlatform({ VERCEL: '1' })).toBe('vercel');
    });

    it('exports Express app cleanly from Vercel entry point backend/index.js without binding a port', async () => {
      expect(typeof vercelEntryApp).toBe('function');
      expect(typeof vercelEntryApp.use).toBe('function');
      const res = await request(vercelEntryApp).get('/health');
      expect(res.statusCode).toBe(200);
      expect(res.body.status).toBe('healthy');
    });

    it('reports Kubernetes unavailable when no in-cluster token or API URL exists', () => {
      delete process.env.KUBERNETES_API_URL;
      delete process.env.KUBERNETES_SERVICE_HOST;
      delete process.env.KUBERNETES_BEARER_TOKEN;
      expect(k8sClient.isK8sAvailable()).toBe(false);
    });

    it('reports Prometheus unavailable in standalone cloud mode when PROMETHEUS_URL is unset', async () => {
      process.env.DEPLOYMENT_ENV = 'cloud';
      delete process.env.PROMETHEUS_URL;
      const res = await queryPrometheus('up');
      expect(res.available).toBe(false);
      expect(res.result).toEqual([]);
      expect(res.error).toMatch(/not configured/i);
    });

    it('recovers cleanly when ensureInitialized encounters a transient DB failure', async () => {
      const { pool } = require('../src/db');
      const { ensureInitialized, resetInitState, REQUIRED_TABLES } = require('../src/db/init');

      resetInitState();
      const querySpy = jest
        .spyOn(pool, 'query')
        .mockRejectedValueOnce(new Error('Neon cold start timeout'))
        .mockResolvedValueOnce({
          rows: REQUIRED_TABLES.map(t => ({ table_name: t })),
        })
        .mockResolvedValueOnce({
          rows: [{ '?column?': 1 }],
        });

      try {
        await expect(ensureInitialized()).rejects.toThrow('Neon cold start timeout');
        // Second call must retry and succeed instead of staying poisoned
        await expect(ensureInitialized()).resolves.toBeUndefined();
        expect(querySpy).toHaveBeenCalledTimes(3);
      } finally {
        querySpy.mockRestore();
        resetInitState();
      }
    });
  });

  describe('Phase 12H Environment Runtime, Remediation Capability & RCA Evidence Honesty', () => {
    const origEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...origEnv };
      jest.restoreAllMocks();
    });

    it('reports dynamic runtime metadata and remediation availability in /api/system/status', async () => {
      const { pool } = require('../src/db');
      const { getSystemStatus } = require('../src/controllers/sys.controller');

      process.env.VERCEL = '1';
      process.env.DEPLOYMENT_ENV = 'cloud';
      process.env.JWT_SECRET = 'phase12h_cloud_jwt_secret_123456';

      jest.spyOn(k8sClient, 'isK8sAvailable').mockReturnValue(false);
      jest.spyOn(pool, 'query').mockResolvedValue({ rows: [{ '?column?': 1 }] });

      const token = jwt.sign({ id: 1, email: 'ops@healops.dev' }, process.env.JWT_SECRET);
      const req = { headers: { authorization: `Bearer ${token}` } };
      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      };
      const next = jest.fn();

      await getSystemStatus(req, res, next);
      expect(next).not.toHaveBeenCalled();
      const payload = res.json.mock.calls[0][0];

      expect(payload.environment).toBe('cloud');
      expect(payload.platform).toBe('vercel');
      expect(payload.services.backend.framework).toMatch(/^Express \d+/);
      expect(payload.services.backend.runtime).toBe('Vercel Serverless');
      expect(payload.remediation.available).toBe(false);
      expect(payload.remediation.mode).toBe('unavailable');
      expect(payload.remediation.allowed_actions).toContain('restart_deployment');
    });

    it('reports remediation available when Kubernetes connectivity is verified', async () => {
      const { pool } = require('../src/db');
      const { getSystemStatus } = require('../src/controllers/sys.controller');

      delete process.env.VERCEL;
      delete process.env.DEPLOYMENT_ENV;
      process.env.JWT_SECRET = 'phase12h_k8s_jwt_secret_123456';

      jest.spyOn(k8sClient, 'isK8sAvailable').mockReturnValue(true);
      jest.spyOn(k8sClient, 'getDeployment').mockResolvedValue({
        metadata: { name: 'healops-backend' },
        spec: { replicas: 1 },
        status: { replicas: 1, readyReplicas: 1, availableReplicas: 1, updatedReplicas: 1 },
      });
      jest.spyOn(pool, 'query').mockResolvedValue({ rows: [{ '?column?': 1 }] });

      const token = jwt.sign({ id: 2, email: 'k8s@healops.dev' }, process.env.JWT_SECRET);
      const req = { headers: { authorization: `Bearer ${token}` } };
      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      };
      const next = jest.fn();

      await getSystemStatus(req, res, next);
      const payload = res.json.mock.calls[0][0];

      expect(payload.environment).toBe('kubernetes');
      expect(payload.kubernetes.deployment.replicas).toBe(1);
      expect(payload.kubernetes.deployment.readyReplicas).toBe(1);
      expect(payload.kubernetes.deployment.availableReplicas).toBe(1);
      expect(payload.kubernetes.deployment.updatedReplicas).toBe(1);
      expect(payload.remediation.available).toBe(true);
      expect(payload.remediation.mode).toBe('in-cluster-rbac');
      expect(payload.remediation.service_account).toBe('healops-remediation-sa');
    });

    it('frames rule-based RCA as alert-derived hypothesis without unmeasured threshold claims when Prometheus is unavailable', () => {
      const { generateRuleBasedAnalysis } = require('../src/services/analysisEngine.service');

      const alertNames = [
        'HighHTTPErrorRate',
        'HighContainerMemoryUsage',
        'HighCPUThrottling',
        'BackendUnavailable',
        'HighAPILatency',
        'PodCrashLooping',
      ];

      for (const alertname of alertNames) {
        const result = generateRuleBasedAnalysis(
          {
            id: 99,
            alertname,
            severity: 'warning',
            summary: `Synthetic ${alertname}`,
            labels: { component: 'demo-service', pod: 'demo-pod' },
          },
          {
            prometheus: { reachable: false, metrics: {}, derived: { memory_usage_percent: null } },
            timeline: [],
          }
        );

        expect(result.confidence).toBe('low (40%)');
        expect(result.evidence.corroborating_metrics).toEqual([]);
        expect(result.evidence.telemetry_available).toBe(false);
        expect(result.evidence.evidence_classification).toBe('alert_payload_only');
        expect(result.probable_root_cause).toMatch(/hypothesis|unmeasured/i);
        expect(result.probable_root_cause).not.toMatch(/exceeding 10%|exceeding 25%|exceeding 1\.5/i);
        expect(result.explanation).not.toMatch(/exceeds 85%|up == 0|> 1\.5s/i);
        expect(result.explanation).toMatch(/Prometheus query API was unavailable/i);
      }
    });

    it('includes measured metrics and higher confidence when Prometheus telemetry is available', () => {
      const { generateRuleBasedAnalysis } = require('../src/services/analysisEngine.service');

      const result = generateRuleBasedAnalysis(
        {
          id: 100,
          alertname: 'HighHTTPErrorRate',
          severity: 'critical',
          summary: '5xx spike',
          labels: { component: 'healops-backend', pod: 'healops-backend-abc' },
        },
        {
          prometheus: {
            reachable: true,
            metrics: {
              httpErrorRate: { status: 'available', value: '14.25' },
              httpRequestRate: { status: 'available', value: '8.50' },
            },
            derived: { memory_usage_percent: null },
          },
          timeline: [{ event_type: 'firing', summary: 'Alert triggered' }],
        }
      );

      expect(result.confidence).toBe('high (92%)');
      expect(result.evidence.telemetry_available).toBe(true);
      expect(result.evidence.evidence_classification).toBe('measured_prometheus_telemetry');
      expect(result.evidence.corroborating_metrics).toEqual([
        'HTTP 5xx Error Rate: 14.25%',
        'Total request throughput: 8.50 req/s',
      ]);
      expect(result.probable_root_cause).toMatch(/14\.25%/);
    });
  });
});
