import 'reflect-metadata';
import { loadDbEnv } from '../config/env.js';
import { createDataSource } from './data-source.js';

async function main(): Promise<void> {
  const env = loadDbEnv();
  const dataSource = createDataSource({
    databaseUrl: env.DATABASE_URL,
    ssl: env.DATABASE_SSL,
  });

  await dataSource.initialize();
  try {
    const executed = await dataSource.runMigrations();
    console.log(
      JSON.stringify({
        event: 'migrations_completed',
        count: executed.length,
        migrations: executed.map((m) => m.name),
      }),
    );
  } finally {
    await dataSource.destroy();
  }
}

main().catch((err) => {
  console.error('Migration execution failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
