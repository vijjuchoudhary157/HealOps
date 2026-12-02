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
        });

      try {
        await expect(ensureInitialized()).rejects.toThrow('Neon cold start timeout');
        // Second call must retry and succeed instead of staying poisoned
        await expect(ensureInitialized()).resolves.toBeUndefined();
        expect(querySpy).toHaveBeenCalledTimes(2);
      } finally {
        querySpy.mockRestore();
        resetInitState();
      }
    });
  });
});
