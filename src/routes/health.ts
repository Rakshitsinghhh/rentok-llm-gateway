import { Router, type Request, type Response } from 'express';
import { formatErrorResponse } from '../lib/errors.js';

export type ReadinessChecker = () => Promise<boolean>;

export function createHealthRouter(checkReady: ReadinessChecker): Router {
  const router = Router();

  router.get('/health', (_req: Request, res: Response) => {
    res.status(200).json({ status: 'ok' });
  });

  router.get('/ready', async (req: Request, res: Response) => {
    try {
      const healthy = await checkReady();
      if (!healthy) {
        res
          .status(503)
          .json(
            formatErrorResponse(
              'SERVICE_UNAVAILABLE',
              'Database readiness check failed.',
              req.requestId ?? 'unknown',
            ),
          );
        return;
      }
      res.status(200).json({ status: 'ready' });
    } catch {
      res
        .status(503)
        .json(
          formatErrorResponse(
            'SERVICE_UNAVAILABLE',
            'Database readiness check failed.',
            req.requestId ?? 'unknown',
          ),
        );
    }
  });

  return router;
}
