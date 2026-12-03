const MIGRATIONS = [
  {
    version: 1,
    name: '001_add_application_monitoring',
    upSql: `
      CREATE TABLE IF NOT EXISTS monitored_applications (
        id SERIAL PRIMARY KEY,
        owner_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(120) NOT NULL,
        target_url TEXT NOT NULL,
        origin VARCHAR(255) NOT NULL,
        description TEXT,
        expected_status INTEGER NOT NULL DEFAULT 200,
        response_time_threshold_ms INTEGER NOT NULL DEFAULT 2000,
        check_interval_minutes INTEGER NOT NULL DEFAULT 10,
        consecutive_failure_threshold INTEGER NOT NULL DEFAULT 2,
        is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        is_demo_mode BOOLEAN NOT NULL DEFAULT FALSE,
        demo_expires_at TIMESTAMP WITH TIME ZONE,
        ownership_verified BOOLEAN NOT NULL DEFAULT FALSE,
        verification_token VARCHAR(128) NOT NULL,
        verification_method VARCHAR(50) NOT NULL DEFAULT 'well_known_https',
        verified_at TIMESTAMP WITH TIME ZONE,
        current_state VARCHAR(50) NOT NULL DEFAULT 'pending_verification',
        last_checked_at TIMESTAMP WITH TIME ZONE,
        next_check_at TIMESTAMP WITH TIME ZONE,
        last_status_code INTEGER,
        last_response_time_ms INTEGER,
        last_failure_type VARCHAR(100),
        last_failure_message TEXT,
        last_observed_failure_at TIMESTAMP WITH TIME ZONE,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        consecutive_successes INTEGER NOT NULL DEFAULT 0,
        lease_owner VARCHAR(128),
        lease_expires_at TIMESTAMP WITH TIME ZONE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_monitored_apps_owner ON monitored_applications(owner_user_id);
      CREATE INDEX IF NOT EXISTS idx_monitored_apps_due
        ON monitored_applications(ownership_verified, is_enabled, next_check_at);

      CREATE TABLE IF NOT EXISTS monitoring_checks (
        id SERIAL PRIMARY KEY,
        application_id INTEGER NOT NULL REFERENCES monitored_applications(id) ON DELETE CASCADE,
        triggered_by VARCHAR(32) NOT NULL DEFAULT 'manual',
        success BOOLEAN NOT NULL,
        status_code INTEGER,
        response_time_ms INTEGER,
        failure_type VARCHAR(100),
        error_message TEXT,
        resolved_ip VARCHAR(64),
        tls_authorized BOOLEAN,
        checked_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_monitoring_checks_app_time
        ON monitoring_checks(application_id, checked_at DESC);

      CREATE TABLE IF NOT EXISTS monitoring_scheduler_state (
        id VARCHAR(64) PRIMARY KEY,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        last_run_started_at TIMESTAMP WITH TIME ZONE,
        last_run_completed_at TIMESTAMP WITH TIME ZONE,
        last_run_status VARCHAR(50),
        last_run_checked_count INTEGER NOT NULL DEFAULT 0,
        last_run_error TEXT,
        daily_checks_date DATE NOT NULL DEFAULT CURRENT_DATE,
        daily_checks_count INTEGER NOT NULL DEFAULT 0,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      INSERT INTO monitoring_scheduler_state (id, enabled)
      VALUES ('default', TRUE)
      ON CONFLICT (id) DO NOTHING;

      CREATE TABLE IF NOT EXISTS demo_target_state (
        id VARCHAR(64) PRIMARY KEY,
        simulated_status_code INTEGER NOT NULL DEFAULT 200,
        failure_reason TEXT,
        verification_token VARCHAR(128),
        updated_by VARCHAR(255),
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      INSERT INTO demo_target_state (id, simulated_status_code)
      VALUES ('default', 200)
      ON CONFLICT (id) DO NOTHING;

      ALTER TABLE incidents
        ADD COLUMN IF NOT EXISTS application_id INTEGER REFERENCES monitored_applications(id) ON DELETE CASCADE;
      ALTER TABLE incidents
        ADD COLUMN IF NOT EXISTS owner_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
      ALTER TABLE incidents
        ADD COLUMN IF NOT EXISTS incident_source VARCHAR(50) NOT NULL DEFAULT 'alertmanager';

      CREATE INDEX IF NOT EXISTS idx_incidents_application_id ON incidents(application_id);
      CREATE INDEX IF NOT EXISTS idx_incidents_owner_user_id ON incidents(owner_user_id);
      CREATE INDEX IF NOT EXISTS idx_incidents_source ON incidents(incident_source);
    `,
    rollbackNotes: `
      -- Non-destructive reverse order cleanup (preserves base 6 tables and Alertmanager/Kubernetes incidents):
      -- DELETE FROM incidents WHERE application_id IS NOT NULL;
      -- DROP INDEX IF EXISTS idx_incidents_source;
      -- DROP INDEX IF EXISTS idx_incidents_owner_user_id;
      -- DROP INDEX IF EXISTS idx_incidents_application_id;
      -- ALTER TABLE incidents DROP COLUMN IF EXISTS incident_source;
      -- ALTER TABLE incidents DROP COLUMN IF EXISTS owner_user_id;
      -- ALTER TABLE incidents DROP COLUMN IF EXISTS application_id;
      -- DROP TABLE IF EXISTS demo_target_state;
      -- DROP TABLE IF EXISTS monitoring_scheduler_state;
      -- DROP TABLE IF EXISTS monitoring_checks;
      -- DROP TABLE IF EXISTS monitored_applications;
      -- DELETE FROM schema_migrations WHERE version = 1;
    `,
  },
];

const LATEST_MIGRATION_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

/**
 * Execute all pending additive migrations safely inside an advisory-locked transaction.
 * Idempotent across concurrent cold starts and upgrades from legacy 6-table schemas.
 */
async function applyPendingMigrations(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      applied_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);

  const appliedRes = await client.query('SELECT version FROM schema_migrations');
  const appliedVersions = new Set(appliedRes.rows.map((r) => Number(r.version)));

  const newlyApplied = [];
  for (const migration of MIGRATIONS) {
    if (appliedVersions.has(migration.version)) {
      continue;
    }
    await client.query(migration.upSql);
    await client.query(
      `INSERT INTO schema_migrations (version, name)
       VALUES ($1, $2)
       ON CONFLICT (version) DO NOTHING`,
      [migration.version, migration.name]
    );
    newlyApplied.push(migration.version);
  }

  return newlyApplied;
}

module.exports = {
  MIGRATIONS,
  LATEST_MIGRATION_VERSION,
  applyPendingMigrations,
};
