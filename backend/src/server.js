const app = require('./app');
const { pool } = require('./db');
const { createTables } = require('./db/init');
const { validateSecurityConfig, getDeploymentEnvironment } = require('./config/security');
const {
  waitForActiveRemediations,
  reconcileInterruptedRemediations
} = require('./services/remediation.service');

const PORT = process.env.PORT || 5000;
const HOST = '0.0.0.0';

let httpServer = null;
let shuttingDown = false;

const shutdownGracefully = async (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Server] Received ${signal}, draining active remediations before exit...`);
  try {
    if (httpServer) {
      httpServer.close();
    }
    await waitForActiveRemediations(25000);
    await pool.end();
  } catch (err) {
    console.warn('[Server] Shutdown cleanup warning:', err.message);
  }
  process.exit(0);
};

const startServer = async () => {
  try {
    // Enforce mandatory security config (e.g. JWT_SECRET in production/cloud) before startup
    validateSecurityConfig();

    // Validate database connection before starting
    await pool.query('SELECT 1');
    console.log('Database connected successfully.');

    // Ensure database tables exist
    await createTables();

    // Clean up any stale in-flight remediations interrupted by an unclean pod termination
    await reconcileInterruptedRemediations();

    httpServer = app.listen(PORT, HOST, () => {
      console.log(`Backend server running on ${HOST}:${PORT} (environment: ${getDeploymentEnvironment()})`);
    });

    process.once('SIGTERM', () => shutdownGracefully('SIGTERM'));
    process.once('SIGINT', () => shutdownGracefully('SIGINT'));
  } catch (err) {
    console.error('Startup failed. Exiting...', err.message);
    process.exit(1);
  }
};

if (require.main === module) {
  startServer();
}

module.exports = { startServer, app };
