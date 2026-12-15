import { describe, expect, it } from 'vitest';
import { loadDbEnv } from '../../src/config/env.js';
import {
  createDataSourceFromEnv,
  DEFAULT_DB_CONNECT_TIMEOUT_MS,
  DEFAULT_DB_POOL_MAX,
  DEFAULT_DB_STATEMENT_TIMEOUT_MS,
  resolveDatabaseSslConfig,
} from '../../src/db/data-source.js';

describe('database DataSource configuration', () => {
  it('uses conservative pool and timeout defaults compatible with serverless PostgreSQL', () => {
    const dbEnv = loadDbEnv({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://user:pw@ep-test.neon.tech/neondb?sslmode=verify-full',
    });

    expect(dbEnv.DATABASE_POOL_MAX).toBe(DEFAULT_DB_POOL_MAX);
    expect(dbEnv.DATABASE_CONNECT_TIMEOUT_MS).toBe(DEFAULT_DB_CONNECT_TIMEOUT_MS);
    expect(dbEnv.DATABASE_STATEMENT_TIMEOUT_MS).toBe(DEFAULT_DB_STATEMENT_TIMEOUT_MS);
    expect(DEFAULT_DB_POOL_MAX).toBe(5);
    expect(DEFAULT_DB_CONNECT_TIMEOUT_MS).toBe(30000);
    expect(DEFAULT_DB_STATEMENT_TIMEOUT_MS).toBe(15000);

    const ds = createDataSourceFromEnv(dbEnv);
    expect(ds.options.synchronize).toBe(false);
    expect(ds.options.migrationsRun).toBe(false);
    expect(ds.options.extra).toMatchObject({
      max: 5,
      connectionTimeoutMillis: 30000,
      idleTimeoutMillis: 30000,
      statement_timeout: 15000,
    });
    expect((ds.options as { ssl?: unknown }).ssl).toEqual({ rejectUnauthorized: true });
  });

  it('respects custom validated pool and timeout overrides while preserving TLS verification', () => {
    const dbEnv = loadDbEnv({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://user:pw@ep-test.neon.tech/neondb',
      DATABASE_SSL: 'true',
      DATABASE_POOL_MAX: '3',
      DATABASE_CONNECT_TIMEOUT_MS: '45000',
      DATABASE_STATEMENT_TIMEOUT_MS: '20000',
    });

    const ds = createDataSourceFromEnv(dbEnv);
    expect(ds.options.extra).toMatchObject({
      max: 3,
      connectionTimeoutMillis: 45000,
      statement_timeout: 20000,
    });
    expect(resolveDatabaseSslConfig(dbEnv.DATABASE_URL, dbEnv.DATABASE_SSL)).toEqual({
      rejectUnauthorized: true,
    });
  });
});
