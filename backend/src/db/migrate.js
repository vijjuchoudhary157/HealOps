const { pool } = require('./index');
const { BASE_TABLES_SQL } = require('./init');
const { applyPendingMigrations } = require('./migrations');

const runMigration = async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('healops_schema_init'))");
    await client.query(BASE_TABLES_SQL);
    const applied = await applyPendingMigrations(client);
    await client.query('COMMIT');
    console.log(
      applied.length > 0
        ? `Migrations applied successfully: versions [${applied.join(', ')}]`
        : 'Schema is already up to date (no pending migrations)'
    );
    return applied;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Migration failed:', err);
    throw err;
  } finally {
    client.release();
  }
};

if (require.main === module) {
  runMigration()
    .then(() => process.exit(0))
    .catch(() => process.exit(1));
}

module.exports = { runMigration };
