import 'reflect-metadata';
import { createApp } from './app.js';
import { loadAppEnv } from './config/env.js';
import { DEFAULT_MODEL_PRICING } from './config/models.js';
import { createDataSourceFromEnv, verifyMigrationsApplied } from './db/data-source.js';
import { formatDatabaseError } from './lib/db-error.js';
import { createLogger } from './lib/logger.js';
import { createProviderRegistry } from './providers/registry.js';
import { GatewayRepository } from './repositories/gateway-repository.js';
import { KeysRepository } from './repositories/keys-repository.js';

async function main(): Promise<void> {
  const env = loadAppEnv();
  const logger = createLogger(env.LOG_LEVEL);

  const dataSource = createDataSourceFromEnv(env);

  try {
    await dataSource.initialize();
    await verifyMigrationsApplied(dataSource);
  } catch (err) {
    if (dataSource.isInitialized) {
      await dataSource.destroy().catch(() => undefined);
    }
    throw err;
  }

  const keysRepo = new KeysRepository(dataSource);
  const gatewayRepo = new GatewayRepository(dataSource);
  const providerRegistry = createProviderRegistry(env);

  const app = createApp({
    keysRepo,
    gatewayRepo,
    providerRegistry,
    logger,
    providerTimeoutMs: env.PROVIDER_TIMEOUT_MS,
    requestDeadlineMs: env.REQUEST_DEADLINE_MS,
    pricingMap: DEFAULT_MODEL_PRICING,
    docsEnabled: env.DOCS_ENABLED,
  });

  const server = app.listen(env.PORT, '0.0.0.0', () => {
    logger.info(
      {
        port: env.PORT,
        primaryProvider: env.PRIMARY_PROVIDER,
        fallbackEnabled: env.FALLBACK_ENABLED,
      },
      'Gateway server listening',
    );
  });

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Shutdown signal received, draining server');

    const forceTimer = setTimeout(() => {
      logger.error('Graceful shutdown timed out, forcing exit');
      process.exit(1);
    }, 10_000);
    forceTimer.unref();

    server.close(async (closeErr) => {
      try {
        if (dataSource.isInitialized) {
          await dataSource.destroy();
        }
        clearTimeout(forceTimer);
        if (closeErr) {
          logger.error({ errName: closeErr.name }, 'Error during HTTP server close');
          process.exit(1);
        }
        logger.info('Gateway shutdown complete');
        process.exit(0);
      } catch (dbErr) {
        clearTimeout(forceTimer);
        logger.error(
          { errName: dbErr instanceof Error ? dbErr.name : 'UnknownError' },
          'Error closing database pool',
        );
        process.exit(1);
      }
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error(
    JSON.stringify({
      event: 'server_startup_failed',
      error: formatDatabaseError(err),
    }),
  );
  process.exit(1);
});
