const { pool } = require('./index');
const { LATEST_MIGRATION_VERSION, applyPendingMigrations } = require('./migrations');

const BASE_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    email VARCHAR(255) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS tasks (
    id SERIAL PRIMARY KEY,
    title VARCHAR(255) NOT NULL,
    description TEXT,
    priority VARCHAR(50) NOT NULL DEFAULT 'medium',
    status VARCHAR(50) NOT NULL DEFAULT 'pending',
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS incidents (
    id SERIAL PRIMARY KEY,
    fingerprint VARCHAR(255) NOT NULL,
    alertname VARCHAR(255) NOT NULL,
    status VARCHAR(50) NOT NULL DEFAULT 'firing',
    severity VARCHAR(50) NOT NULL DEFAULT 'warning',
    summary TEXT,
    description TEXT,
    labels JSONB NOT NULL DEFAULT '{}'::jsonb,
    annotations JSONB NOT NULL DEFAULT '{}'::jsonb,
    first_seen_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_seen_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    resolved_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
  );

  CREATE UNIQUE INDEX IF NOT EXISTS uq_incidents_fingerprint ON incidents(fingerprint);
  CREATE INDEX IF NOT EXISTS idx_incidents_status ON incidents(status);
  CREATE INDEX IF NOT EXISTS idx_incidents_severity ON incidents(severity);
  CREATE INDEX IF NOT EXISTS idx_incidents_created_at ON incidents(created_at DESC);

  CREATE TABLE IF NOT EXISTS incident_events (
    id SERIAL PRIMARY KEY,
    incident_id INTEGER NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
    event_type VARCHAR(50) NOT NULL,
    summary TEXT NOT NULL,
    details JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_incident_events_incident_id ON incident_events(incident_id);
  CREATE INDEX IF NOT EXISTS idx_incident_events_created_at ON incident_events(created_at DESC);

  CREATE TABLE IF NOT EXISTS incident_analyses (
    id SERIAL PRIMARY KEY,
    incident_id INTEGER NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
    analysis_type VARCHAR(50) NOT NULL,
    provider VARCHAR(50) NOT NULL,
    model VARCHAR(100),
    probable_root_cause TEXT NOT NULL,
    explanation TEXT NOT NULL,
    evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
    recommended_actions JSONB NOT NULL DEFAULT '[]'::jsonb,
    confidence VARCHAR(50) NOT NULL,
    status VARCHAR(50) NOT NULL DEFAULT 'completed',
    error_message TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_incident_analyses_incident_id ON incident_analyses(incident_id);
  CREATE INDEX IF NOT EXISTS idx_incident_analyses_created_at ON incident_analyses(created_at DESC);

  CREATE TABLE IF NOT EXISTS incident_remediations (
    id SERIAL PRIMARY KEY,
    incident_id INTEGER NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
    action_type VARCHAR(100) NOT NULL,
    target_deployment VARCHAR(100) NOT NULL,
    namespace VARCHAR(100) NOT NULL,
    requested_by VARCHAR(255) NOT NULL,
    approval_timestamp TIMESTAMP WITH TIME ZONE NOT NULL,
    execution_started_at TIMESTAMP WITH TIME ZONE,
    execution_completed_at TIMESTAMP WITH TIME ZONE,
    status VARCHAR(50) NOT NULL DEFAULT 'pending',
    result_details JSONB DEFAULT '{}'::jsonb,
    error_details TEXT,
    recovery_verification JSONB DEFAULT '{}'::jsonb,
    recovery_verified BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_remediations_incident_id ON incident_remediations(incident_id);
  CREATE INDEX IF NOT EXISTS idx_remediations_status ON incident_remediations(status);
  CREATE INDEX IF NOT EXISTS idx_remediations_created_at ON incident_remediations(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_remediations_cooldown ON incident_remediations(target_deployment, namespace, created_at DESC);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_remediations_active ON incident_remediations(target_deployment, namespace) WHERE status IN ('pending', 'executing');
`;

const createTables = async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Transaction-level advisory lock prevents concurrent cold-start DDL races (compatible with PgBouncer)
    await client.query("SELECT pg_advisory_xact_lock(hashtext('healops_schema_init'))");
    await client.query(BASE_TABLES_SQL);
    await applyPendingMigrations(client);
    await client.query('COMMIT');
    console.log('Database tables created successfully');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error creating tables:', err.message);
    throw err;
  } finally {
    client.release();
  }
};

const REQUIRED_TABLES = [
  'users',
  'tasks',
  'incidents',
  'incident_events',
  'incident_analyses',
  'incident_remediations',
  'schema_migrations',
  'monitored_applications',
  'monitoring_checks',
  'monitoring_scheduler_state',
  'demo_target_state',
];

let schemaReady = false;
let initInFlight = null;

/**
 * Idempotent once-per-instance schema & migration check for serverless cold starts.
 * Verifies all required tables and latest schema migration version exist before caching schemaReady.
 */
const ensureInitialized = async () => {
  if (schemaReady) return;
  if (!initInFlight) {
    initInFlight = (async () => {
      const checkRes = await pool.query(
        `SELECT table_name
         FROM information_schema.tables
         WHERE table_schema = 'public'
           AND table_name = ANY($1::text[])`,
        [REQUIRED_TABLES]
      );
      const existing = new Set(checkRes.rows.map(r => r.table_name));
      const allTablesPresent = REQUIRED_TABLES.every(t => existing.has(t));

      let latestMigrationApplied = false;
      if (allTablesPresent) {
        const migRes = await pool.query(
          'SELECT 1 FROM schema_migrations WHERE version = $1',
          [LATEST_MIGRATION_VERSION]
        );
        latestMigrationApplied = migRes.rows.length > 0;
      }

      if (!allTablesPresent || !latestMigrationApplied) {
        await createTables();
      }
      schemaReady = true;
    })().catch((err) => {
      initInFlight = null;
      throw err;
    });
  }
  await initInFlight;
};

const resetInitState = () => {
  schemaReady = false;
  initInFlight = null;
};

const dropTables = async () => {
  const queryText = `
    DROP TABLE IF EXISTS monitoring_checks;
    DROP TABLE IF EXISTS incident_remediations;
    DROP TABLE IF EXISTS incident_analyses;
    DROP TABLE IF EXISTS incident_events;
    DROP TABLE IF EXISTS incidents;
    DROP TABLE IF EXISTS monitored_applications;
    DROP TABLE IF EXISTS monitoring_scheduler_state;
    DROP TABLE IF EXISTS demo_target_state;
    DROP TABLE IF EXISTS schema_migrations;
    DROP TABLE IF EXISTS tasks;
    DROP TABLE IF EXISTS users;
  `;

  try {
    await pool.query(queryText);
    console.log('Database tables dropped successfully');
  } catch (err) {
    console.error('Error dropping tables:', err);
    process.exit(1);
  }
};

if (require.main === module) {
  const action = process.argv[2];
  if (action === 'drop') {
    dropTables()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  } else {
    createTables()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  }
}

module.exports = {
  createTables,
  dropTables,
  ensureInitialized,
  resetInitState,
  REQUIRED_TABLES,
  BASE_TABLES_SQL,
};
