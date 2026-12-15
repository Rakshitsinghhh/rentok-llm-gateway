import { Router, type NextFunction, type Request, type Response } from 'express';
import { GatewayHttpError } from '../lib/errors.js';
import type { GatewayRepository } from '../repositories/gateway-repository.js';

export function createUsageRouter(repo: Pick<GatewayRepository, 'getKeyUsage'>): Router {
  const router = Router();

  router.get('/v1/usage', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const authKey = req.authenticatedKey;
      if (!authKey) {
        throw new GatewayHttpError(401, 'INVALID_API_KEY', 'Missing or invalid API key.');
      }

      let summary;
      try {
        summary = await repo.getKeyUsage(authKey.id);
      } catch {
        throw new GatewayHttpError(503, 'SERVICE_UNAVAILABLE', 'Database temporarily unavailable.');
      }

      if (!summary) {
        throw new GatewayHttpError(401, 'INVALID_API_KEY', 'Missing or invalid API key.');
      }

      res.status(200).json(summary);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
