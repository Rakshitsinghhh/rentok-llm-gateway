import { Router, type NextFunction, type Request, type Response } from 'express';
import { GatewayHttpError } from '../lib/errors.js';
import { chatCompletionRequestSchema } from '../schemas/chat.js';
import type { GatewayService } from '../services/gateway.js';

export function createChatRouter(gatewayService: GatewayService): Router {
  const router = Router();

  router.post('/v1/chat/completions', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const authKey = req.authenticatedKey;
      if (!authKey) {
        throw new GatewayHttpError(401, 'INVALID_API_KEY', 'Missing or invalid API key.');
      }

      const parsed = chatCompletionRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        const firstIssue = parsed.error.issues[0];
        const detail = firstIssue ? firstIssue.message : 'Invalid request payload.';
        throw new GatewayHttpError(400, 'INVALID_REQUEST', detail);
      }

      const result = await gatewayService.completeChat({
        requestId: req.requestId,
        keyId: authKey.id,
        payload: parsed.data,
      });

      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
