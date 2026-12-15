import 'reflect-metadata';
import { loadDbEnv } from '../config/env.js';
import { formatDatabaseError } from '../lib/db-error.js';
import { createDataSourceFromEnv, resolveDatabaseSslConfig } from './data-source.js';

async function main(): Promise<void> {
  const env = loadDbEnv();
  const sslEnabled = resolveDatabaseSslConfig(env.DATABASE_URL, env.DATABASE_SSL) !== false;
  const dataSource = createDataSourceFromEnv(env);

  console.log(
    JSON.stringify({
      event: 'db_initializing',
      ssl: sslEnabled,
      poolMax: env.DATABASE_POOL_MAX,
      connectionTimeoutMillis: env.DATABASE_CONNECT_TIMEOUT_MS,
      statementTimeoutMs: env.DATABASE_STATEMENT_TIMEOUT_MS,
    }),
  );

  try {
    await dataSource.initialize();
    console.log(JSON.stringify({ event: 'db_initialized' }));

    console.log(JSON.stringify({ event: 'migrations_running' }));
    const executed = await dataSource.runMigrations();
    console.log(
      JSON.stringify({
        event: 'migrations_completed',
        count: executed.length,
        migrations: executed.map((m) => m.name),
      }),
    );
  } finally {
    if (dataSource.isInitialized) {
      await dataSource.destroy().catch(() => undefined);
    }
  }
}

main().catch((err) => {
  console.error(
    JSON.stringify({
      event: 'migration_failed',
      error: formatDatabaseError(err),
    }),
  );
  process.exit(1);
});
