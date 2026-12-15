import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { GatewayRequest } from '../entities/gateway-request.js';
import { ProviderAttempt } from '../entities/provider-attempt.js';
import { VirtualKey } from '../entities/virtual-key.js';
import { InitialSchema1734200000000 } from './migrations/1734200000000-initial-schema.js';

export interface DataSourceOptionsInput {
  databaseUrl: string;
  ssl?: boolean | undefined;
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
      max: 10,
      connectionTimeoutMillis: 3000,
      idleTimeoutMillis: 30000,
      statement_timeout: 5000,
    },
  });
}

export async function verifyMigrationsApplied(dataSource: DataSource): Promise<void> {
  const hasPending = await dataSource.showMigrations();
  if (hasPending) {
    throw new Error('Pending database migrations detected. Run migrations explicitly before starting.');
  }
}
