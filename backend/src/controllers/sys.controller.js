const jwt = require('jsonwebtoken');
const expressPkg = require('express/package.json');
const { pool } = require('../db');
const k8sClient = require('../services/k8sClient.service');
const { queryPrometheus } = require('../services/evidenceCollector.service');
const { ALLOWED_ACTIONS, ALLOWED_TARGETS, ALLOWED_NAMESPACES } = require('../services/remediation.service');
const {
  getDeploymentEnvironment,
  getCloudPlatform,
  isCloudDeployment,
  isServerlessRuntime,
  getJwtSecret,
} = require('../config/security');

function isRequestAuthenticated(req) {
  const authHeader = req.headers?.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return false;
  }
  const token = authHeader.split(' ')[1];
  try {
    jwt.verify(token, getJwtSecret());
    return true;
  } catch {
    return false;
  }
}

function sanitizePrometheusUrl(rawUrl) {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
    }
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

const getHealth = (req, res) => {
  res.json({
    status: 'healthy',
    service: 'healops-backend',
    timestamp: new Date().toISOString()
  });
};

const getReady = async (req, res, next) => {
  try {
    // Check database connection
    await pool.query('SELECT 1');
    res.status(200).json({ status: 'ready', database: 'connected' });
  } catch (err) {
    res.status(503).json({ status: 'unavailable', database: 'disconnected' });
  }
};

const getSystemStatus = async (req, res, next) => {
  try {
    const authenticated = isRequestAuthenticated(req);
    const isCloud = isCloudDeployment();

    // In standalone cloud deployments, detailed system diagnostics require operator authentication
    if (isCloud && !authenticated) {
      return res.status(401).json({
        error: { message: 'Unauthorized', status: 401 }
      });
    }

    const k8sAvailable = k8sClient.isK8sAvailable();
    const envType = getDeploymentEnvironment();
    const platform = getCloudPlatform();
    const namespace = process.env.KUBERNETES_NAMESPACE || 'healops';

    // 1. Database check & latency
    let dbStatus = 'disconnected';
    let dbLatencyMs = null;
    try {
      const dbStart = Date.now();
      await pool.query('SELECT 1');
      dbLatencyMs = Date.now() - dbStart;
      dbStatus = 'connected';
    } catch {
      dbStatus = 'disconnected';
    }

    // 2. Prometheus probe with 2s timeout (skip cluster DNS wait in standalone cloud if unconfigured)
    let promAvailable = false;
    let promError = null;
    const configuredPromUrl = process.env.PROMETHEUS_URL || null;

    if (envType === 'cloud' && !configuredPromUrl) {
      promAvailable = false;
      promError = 'Prometheus is not configured in standalone cloud deployment (in-cluster service unreachable)';
    } else {
      try {
        const promCheck = await queryPrometheus('up', null, 2000);
        promAvailable = Boolean(promCheck?.available);
        promError = promCheck?.error || null;
      } catch (e) {
        promAvailable = false;
        promError = e.message;
      }
    }

    // For unauthenticated local callers (e.g. smoke checks), return a minimal non-sensitive status payload
    if (!authenticated) {
      return res.json({
        environment: envType,
        version: '1.0.0',
        timestamp: new Date().toISOString(),
        services: {
          backend: { status: 'healthy' },
          database: { status: dbStatus },
          prometheus: { available: promAvailable }
        },
        kubernetes: { available: k8sAvailable }
      });
    }

    // 3. Kubernetes deployment details if in cluster (authenticated only)
    const k8sDetails = {
      available: k8sAvailable,
      cluster_type: envType,
      namespace: namespace
    };

    if (k8sAvailable) {
      try {
        const deploy = await k8sClient.getDeployment(namespace, 'healops-backend');
        const status = deploy?.status || deploy?.body?.status || {};
        const specReplicas = deploy?.spec?.replicas ?? deploy?.body?.spec?.replicas ?? status.replicas ?? 0;
        k8sDetails.deployment = {
          name: 'healops-backend',
          replicas: status.replicas ?? specReplicas,
          readyReplicas: status.readyReplicas ?? 0,
          availableReplicas: status.availableReplicas ?? 0,
          updatedReplicas: status.updatedReplicas ?? 0
        };
      } catch (err) {
        k8sDetails.deploymentError = err.message;
      }
    } else if (envType === 'cloud') {
      k8sDetails.message = 'Kubernetes cluster API unavailable in standalone cloud deployment (in-cluster ServiceAccount token not detected)';
    } else {
      k8sDetails.message = 'Kubernetes in-cluster ServiceAccount token not detected (running in standalone Docker Compose)';
    }

    const mem = process.memoryUsage();
    const expressMajor = String(expressPkg?.version || '5').split('.')[0];
    const runtimeLabel = isServerlessRuntime()
      ? 'Vercel Serverless'
      : envType === 'kubernetes'
      ? 'Kubernetes Pod'
      : 'Node.js Process';

    res.json({
      environment: envType,
      platform: platform,
      version: '1.0.0',
      timestamp: new Date().toISOString(),
      services: {
        backend: {
          status: 'healthy',
          framework: `Express ${expressMajor}`,
          runtime: runtimeLabel,
          uptime_seconds: Math.floor(process.uptime()),
          node_version: process.version,
          memory: {
            heap_used_mb: Math.round(mem.heapUsed / 1024 / 1024 * 10) / 10,
            heap_total_mb: Math.round(mem.heapTotal / 1024 / 1024 * 10) / 10,
            rss_mb: Math.round(mem.rss / 1024 / 1024 * 10) / 10
          }
        },
        database: {
          status: dbStatus,
          latency_ms: dbLatencyMs,
          pool: {
            total: pool.totalCount,
            idle: pool.idleCount,
            waiting: pool.waitingCount
          }
        },
        prometheus: {
          available: promAvailable,
          configured_url: sanitizePrometheusUrl(configuredPromUrl) || (envType === 'cloud' ? null : 'http://healops-prometheus.healops.svc.cluster.local:9090'),
          error: promError
        }
      },
      kubernetes: k8sDetails,
      remediation: {
        available: k8sAvailable,
        mode: k8sAvailable ? 'in-cluster-rbac' : 'unavailable',
        allowed_actions: ALLOWED_ACTIONS,
        allowed_targets: ALLOWED_TARGETS,
        allowed_namespaces: ALLOWED_NAMESPACES,
        default_target: ALLOWED_TARGETS[0] || 'healops-backend',
        default_namespace: namespace,
        service_account: k8sAvailable ? 'healops-remediation-sa' : null,
        reason: k8sAvailable
          ? null
          : k8sDetails.message
      }
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getHealth,
  getReady,
  getSystemStatus
};
