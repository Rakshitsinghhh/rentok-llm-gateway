import crypto from 'node:crypto';

export const VIRTUAL_KEY_PREFIX = 'llmg_';
export const MAX_BEARER_KEY_LENGTH = 128;

export interface GeneratedVirtualKey {
  rawKey: string;
  keyHash: string;
  keyPrefix: string;
}

export function generateVirtualKey(): GeneratedVirtualKey {
  const randomPart = crypto.randomBytes(32).toString('base64url');
  const rawKey = `${VIRTUAL_KEY_PREFIX}${randomPart}`;
  const keyHash = hashVirtualKey(rawKey);
  const keyPrefix = rawKey.slice(0, 12);
  return { rawKey, keyHash, keyPrefix };
}

export function hashVirtualKey(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey, 'utf8').digest('hex');
}

export function extractBearerToken(authorizationHeader: string | string[] | undefined): string | null {
  if (typeof authorizationHeader !== 'string') {
    return null;
  }
  const trimmed = authorizationHeader.trim();
  const match = /^Bearer\s+(\S+)$/i.exec(trimmed);
  if (!match) {
    return null;
  }
  const token = match[1];
  if (!token || token.length > MAX_BEARER_KEY_LENGTH || !token.startsWith(VIRTUAL_KEY_PREFIX)) {
    return null;
  }
  return token;
}
