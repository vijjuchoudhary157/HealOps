const { Pool } = require('pg');
require('dotenv').config();

const isTest = process.env.NODE_ENV === 'test';
const connectionString = isTest ? process.env.TEST_DATABASE_URL : process.env.DATABASE_URL;

if (!connectionString) {
  console.error(`Missing ${isTest ? 'TEST_DATABASE_URL' : 'DATABASE_URL'} environment variable`);
  process.exit(1);
}

/**
 * Build PostgreSQL Pool options while respecting SSL parameters in the connection string
 * and keeping non-SSL local Docker/Kubernetes connections backward-compatible.
 */
function buildPoolConfig(connStr, env = process.env) {
  const config = {
    connectionString: connStr,
  };

  const dbSsl = (env.DATABASE_SSL || '').trim().toLowerCase();
  if (dbSsl === 'true') {
    config.ssl = true;
  } else if (dbSsl === 'false') {
    config.ssl = false;
  }

  return config;
}

const pool = new Pool(buildPoolConfig(connectionString));

// Prevent unhandled idle client errors (e.g. Neon scale-to-zero disconnects) from crashing the process
pool.on('error', (err) => {
  console.error('[DB Pool] Unexpected error on idle PostgreSQL client:', err.message);
});

module.exports = {
  query: (text, params) => pool.query(text, params),
  pool,
  buildPoolConfig,
};
