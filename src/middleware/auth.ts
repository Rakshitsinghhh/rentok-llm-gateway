import type { NextFunction, Request, Response } from 'express';
import { GatewayHttpError } from '../lib/errors.js';
import { extractBearerToken, hashVirtualKey } from '../lib/keys.js';
import type { KeysRepository } from '../repositories/keys-repository.js';

export function createAuthMiddleware(keysRepo: Pick<KeysRepository, 'findActiveByHash'>) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    const rawToken = extractBearerToken(req.headers.authorization);
    if (!rawToken) {
      next(new GatewayHttpError(401, 'INVALID_API_KEY', 'Missing or invalid API key.'));
      return;
    }

    const keyHash = hashVirtualKey(rawToken);
    let keyRecord: Awaited<ReturnType<KeysRepository['findActiveByHash']>>;
    try {
      keyRecord = await keysRepo.findActiveByHash(keyHash);
    } catch {
      next(new GatewayHttpError(503, 'SERVICE_UNAVAILABLE', 'Database temporarily unavailable.'));
      return;
    }

    if (!keyRecord) {
      next(new GatewayHttpError(401, 'INVALID_API_KEY', 'Missing or invalid API key.'));
      return;
    }

    req.authenticatedKey = {
      id: keyRecord.id,
      name: keyRecord.name,
      keyPrefix: keyRecord.keyPrefix,
    };
    next();
  };
}
