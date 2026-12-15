import 'reflect-metadata';
import { DataSource } from 'typeorm';
import type { DbEnv } from '../config/env.js';
import { GatewayRequest } from '../entities/gateway-request.js';
import { ProviderAttempt } from '../entities/provider-attempt.js';
import { VirtualKey } from '../entities/virtual-key.js';
import { InitialSchema1734200000000 } from './migrations/1734200000000-initial-schema.js';

export const DEFAULT_DB_POOL_MAX = 5;
export const DEFAULT_DB_CONNECT_TIMEOUT_MS = 30000;
export const DEFAULT_DB_STATEMENT_TIMEOUT_MS = 15000;
export const DEFAULT_DB_IDLE_TIMEOUT_MS = 30000;

export interface DataSourceOptionsInput {
  databaseUrl: string;
  ssl?: boolean | undefined;
  poolMax?: number | undefined;
  connectionTimeoutMillis?: number | undefined;
  statementTimeoutMs?: number | undefined;
}

export function resolveDatabaseSslConfig(
  databaseUrl: string,
  explicitSsl?: boolean,
): false | { rejectUnauthorized: true } {
  if (explicitSsl === true) {
    return { rejectUnauthorized: true };
  }
  if (explicitSsl === false) {
    return false;
  }
  try {
    const parsed = new URL(databaseUrl);
    const sslmode = parsed.searchParams.get('sslmode')?.toLowerCase();
    if (sslmode === 'require' || sslmode === 'verify-ca' || sslmode === 'verify-full') {
      return { rejectUnauthorized: true };
    }
  } catch {
    // Fall back to non-TLS if URL cannot be parsed and explicitSsl is unset.
  }
  return false;
}

export function createDataSource(options: DataSourceOptionsInput): DataSource {
  return new DataSource({
    type: 'postgres',
    url: options.databaseUrl,
    synchronize: false,
    migrationsRun: false,
    logging: false,
    entities: [VirtualKey, GatewayRequest, ProviderAttempt],
    migrations: [InitialSchema1734200000000],
    ssl: resolveDatabaseSslConfig(options.databaseUrl, options.ssl),
    extra: {
      max: options.poolMax ?? DEFAULT_DB_POOL_MAX,
      connectionTimeoutMillis: options.connectionTimeoutMillis ?? DEFAULT_DB_CONNECT_TIMEOUT_MS,
      idleTimeoutMillis: DEFAULT_DB_IDLE_TIMEOUT_MS,
      statement_timeout: options.statementTimeoutMs ?? DEFAULT_DB_STATEMENT_TIMEOUT_MS,
    },
  });
}

export function createDataSourceFromEnv(env: DbEnv): DataSource {
  return createDataSource({
    databaseUrl: env.DATABASE_URL,
    ssl: env.DATABASE_SSL,
    poolMax: env.DATABASE_POOL_MAX,
    connectionTimeoutMillis: env.DATABASE_CONNECT_TIMEOUT_MS,
    statementTimeoutMs: env.DATABASE_STATEMENT_TIMEOUT_MS,
  });
}

export async function verifyMigrationsApplied(dataSource: DataSource): Promise<void> {
  const hasPending = await dataSource.showMigrations();
  if (hasPending) {
    throw new Error('Pending database migrations detected. Run migrations explicitly before starting.');
  }
}
