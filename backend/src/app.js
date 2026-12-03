require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { metricsMiddleware } = require('./middleware/metrics.middleware');
const logger = require('./middleware/logger.middleware');
const errorHandler = require('./middleware/error.middleware');
const {
  isCloudDeployment,
  isServerlessRuntime,
  parseAllowedOrigins,
  validateSecurityConfig,
} = require('./config/security');
const { ensureInitialized } = require('./db/init');

const sysRoutes = require('./routes/sys.routes');
const authRoutes = require('./routes/auth.routes');
const tasksRoutes = require('./routes/tasks.routes');
const incidentsRoutes = require('./routes/incidents.routes');
const analysisRoutes = require('./routes/analysis.routes');
const remediationRoutes = require('./routes/remediation.routes');
const applicationsRoutes = require('./routes/applications.routes');
const monitoringRoutes = require('./routes/monitoring.routes');
const demoTargetRoutes = require('./routes/demoTarget.routes');
const { getWellKnownVerification } = require('./controllers/demoTarget.controller');

const app = express();

function buildCorsOptions(env = process.env) {
  const allowedOrigins = parseAllowedOrigins(env);
  const isCloud = isCloudDeployment(env);

  // Preserve open local development/Compose/Kubernetes behavior when CORS_ORIGIN is unset locally
  if (allowedOrigins.length === 0 && !isCloud) {
    return {};
  }

  return {
    origin: (requestOrigin, callback) => {
      // Allow server-to-server requests without an Origin header (Alertmanager webhooks, health probes, curl)
      if (!requestOrigin) {
        return callback(null, true);
      }

      const normalizedOrigin = requestOrigin.trim().replace(/\/+$/, '');
      if (allowedOrigins.includes(normalizedOrigin)) {
        return callback(null, true);
      }

      const err = new Error('Not allowed by CORS policy');
      err.statusCode = 403;
      return callback(err);
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Demo-Control-Secret'],
    credentials: true,
    optionsSuccessStatus: 204,
  };
}

// Global Middleware
app.use(cors(buildCorsOptions()));
app.use(express.json());
app.use(logger);
app.use(metricsMiddleware);

// Serverless cold-start bootstrap (validates security & ensures schema once per instance)
app.use(async (req, res, next) => {
  if (!isServerlessRuntime() || req.method === 'OPTIONS' || req.path === '/health') {
    return next();
  }
  try {
    validateSecurityConfig();
    await ensureInitialized();
    return next();
  } catch (err) {
    return next(err);
  }
});

// Routes
app.use('/', sysRoutes);
app.use('/api/system', sysRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/tasks', tasksRoutes);
app.use('/api/incidents', incidentsRoutes);
app.use('/api/analysis', analysisRoutes);
app.use('/api/remediations', remediationRoutes);
app.use('/api/applications', applicationsRoutes);
app.use('/api/monitoring', monitoringRoutes);
app.use('/api/demo-target', demoTargetRoutes);
app.get('/.well-known/healops-verification.txt', getWellKnownVerification);

// 404 Handler
app.use((req, res, next) => {
  res.status(404).json({ error: { message: 'Not Found', status: 404 } });
});

// Error Handler
app.use(errorHandler);

app.buildCorsOptions = buildCorsOptions;

module.exports = app;
