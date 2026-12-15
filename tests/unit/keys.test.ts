import { describe, expect, it } from 'vitest';
import {
  extractBearerToken,
  generateVirtualKey,
  hashVirtualKey,
  MAX_BEARER_KEY_LENGTH,
  VIRTUAL_KEY_PREFIX,
} from '../../src/lib/keys.js';

describe('virtual key cryptography and bearer parsing', () => {
  it('generates prefixed high-entropy keys with 64-char sha256 digest', () => {
    const k1 = generateVirtualKey();
    const k2 = generateVirtualKey();

    expect(k1.rawKey.startsWith(VIRTUAL_KEY_PREFIX)).toBe(true);
    expect(k1.keyPrefix).toBe(k1.rawKey.slice(0, 12));
    expect(k1.keyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(k1.keyHash).toBe(hashVirtualKey(k1.rawKey));
    expect(k1.rawKey).not.toBe(k2.rawKey);
    expect(k1.keyHash).not.toBe(k2.keyHash);
  });

  it('parses valid Bearer tokens and rejects malformed or oversized headers', () => {
    const valid = generateVirtualKey().rawKey;
    expect(extractBearerToken(`Bearer ${valid}`)).toBe(valid);
    expect(extractBearerToken(`bearer ${valid}`)).toBe(valid);
    expect(extractBearerToken(undefined)).toBeNull();
    expect(extractBearerToken(`Basic ${valid}`)).toBeNull();
    expect(extractBearerToken('Bearer wrongprefix_123')).toBeNull();
    expect(extractBearerToken(`Bearer llmg_${'a'.repeat(MAX_BEARER_KEY_LENGTH)}`)).toBeNull();
    expect(extractBearerToken([`Bearer ${valid}`])).toBeNull();
  });
});
