import express, { type Express } from 'express';
import type { Logger } from 'pino';
import type { ModelPriceMap } from './config/models.js';
import { createDocsRouter } from './docs/swagger.js';
import { createAuthMiddleware } from './middleware/auth.js';
import { createErrorHandler, notFoundHandler } from './middleware/error-handler.js';
import { requestIdMiddleware } from './middleware/request-id.js';
import type { ProviderRegistry } from './providers/registry.js';
import type { GatewayRepository } from './repositories/gateway-repository.js';
import type { KeysRepository } from './repositories/keys-repository.js';
import { createChatRouter } from './routes/chat.js';
import { createHealthRouter } from './routes/health.js';
import { createUsageRouter } from './routes/usage.js';
import { JSON_BODY_LIMIT } from './schemas/chat.js';
import { GatewayService } from './services/gateway.js';

export interface AppDependencies {
  keysRepo: Pick<KeysRepository, 'findActiveByHash'>;
  gatewayRepo: GatewayRepository;
  providerRegistry: ProviderRegistry;
  logger: Logger;
  providerTimeoutMs: number;
  requestDeadlineMs: number;
  pricingMap: ModelPriceMap;
  docsEnabled?: boolean;
}

export function createApp(deps: AppDependencies): Express {
  const app = express();
  app.disable('x-powered-by');

  app.use(requestIdMiddleware);
  app.use(express.json({ limit: JSON_BODY_LIMIT, strict: true }));

  app.use(createHealthRouter(() => deps.gatewayRepo.checkReadiness()));

  if (deps.docsEnabled ?? true) {
    app.get('/', (_req, res) => {
      res.redirect(302, '/docs/');
    });
    app.use(createDocsRouter());
  }

  const authMiddleware = createAuthMiddleware(deps.keysRepo);
  const gatewayService = new GatewayService(
    deps.gatewayRepo,
    deps.providerRegistry,
    {
      providerTimeoutMs: deps.providerTimeoutMs,
      requestDeadlineMs: deps.requestDeadlineMs,
      pricingMap: deps.pricingMap,
    },
    deps.logger,
  );

  app.use('/v1/chat/completions', authMiddleware);
  app.use('/v1/usage', authMiddleware);
  app.use(createChatRouter(gatewayService));
  app.use(createUsageRouter(deps.gatewayRepo));

  app.use(notFoundHandler);
  app.use(createErrorHandler(deps.logger));

  return app;
}
