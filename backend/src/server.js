const app = require('./app');
const { pool } = require('./db');
const { createTables } = require('./db/init');
const { validateSecurityConfig, getDeploymentEnvironment } = require('./config/security');

const PORT = process.env.PORT || 5000;
const HOST = '0.0.0.0';

const startServer = async () => {
  try {
    // Enforce mandatory security config (e.g. JWT_SECRET in production/cloud) before startup
    validateSecurityConfig();

    // Validate database connection before starting
    await pool.query('SELECT 1');
    console.log('Database connected successfully.');

    // Ensure database tables exist
    await createTables();

    app.listen(PORT, HOST, () => {
      console.log(`Backend server running on ${HOST}:${PORT} (environment: ${getDeploymentEnvironment()})`);
    });
  } catch (err) {
    console.error('Startup failed. Exiting...', err.message);
    process.exit(1);
  }
};

if (require.main === module) {
  startServer();
}

module.exports = { startServer, app };
