import { describe, expect, it } from 'vitest';
import { loadAppEnv } from '../../src/config/env.js';

const validDevEnv: NodeJS.ProcessEnv = {
  NODE_ENV: 'development',
  PORT: '3000',
  DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/gateway',
  PRIMARY_PROVIDER: 'nvidia',
  PRIMARY_BASE_URL: 'http://localhost:8080/v1',
  PRIMARY_API_KEY: 'test-key',
  PRIMARY_MODEL: 'meta/llama-3.1-8b-instruct',
  FALLBACK_ENABLED: 'false',
  PROVIDER_TIMEOUT_MS: '15000',
  REQUEST_DEADLINE_MS: '35000',
  LOG_LEVEL: 'info',
};

describe('environment validation', () => {
  it('accepts valid development config', () => {
    const parsed = loadAppEnv(validDevEnv);
    expect(parsed.PORT).toBe(3000);
    expect(parsed.FALLBACK_ENABLED).toBe(false);
  });

  it('requires https:// for provider URLs in production', () => {
    expect(() =>
      loadAppEnv({
        ...validDevEnv,
        NODE_ENV: 'production',
        PRIMARY_BASE_URL: 'http://example.com/v1',
      }),
    ).toThrow(/https:\/\//i);
  });

  it('rejects REQUEST_DEADLINE_MS <= PROVIDER_TIMEOUT_MS', () => {
    expect(() =>
      loadAppEnv({
        ...validDevEnv,
        PROVIDER_TIMEOUT_MS: '15000',
        REQUEST_DEADLINE_MS: '15000',
      }),
    ).toThrow(/REQUEST_DEADLINE_MS/);
  });

  it('requires fallback credentials and URL when FALLBACK_ENABLED=true', () => {
    expect(() =>
      loadAppEnv({
        ...validDevEnv,
        FALLBACK_ENABLED: 'true',
      }),
    ).toThrow(/FALLBACK_API_KEY/);
  });

  it('rejects test database configuration in production', () => {
    expect(() =>
      loadAppEnv({
        ...validDevEnv,
        NODE_ENV: 'production',
        PRIMARY_BASE_URL: 'https://api.groq.com/openai/v1',
        DATABASE_URL: 'postgresql://postgres:pw@db.example.com:5432/llm_gateway_test',
      }),
    ).toThrow(/test database/i);

    expect(() =>
      loadAppEnv({
        ...validDevEnv,
        NODE_ENV: 'production',
        PRIMARY_BASE_URL: 'https://api.groq.com/openai/v1',
        DATABASE_URL: 'postgresql://postgres:pw@db.example.com:5432/llm_gateway',
        TEST_DATABASE_URL: 'postgresql://postgres:pw@db.example.com:5432/llm_gateway',
      }),
    ).toThrow(/TEST_DATABASE_URL/);
  });

  it('validates database pool and timeout settings within bounds', () => {
    const defaults = loadAppEnv(validDevEnv);
    expect(defaults.DATABASE_POOL_MAX).toBe(5);
    expect(defaults.DATABASE_CONNECT_TIMEOUT_MS).toBe(30000);
    expect(defaults.DATABASE_STATEMENT_TIMEOUT_MS).toBe(15000);

    expect(() =>
      loadAppEnv({
        ...validDevEnv,
        DATABASE_CONNECT_TIMEOUT_MS: '500',
      }),
    ).toThrow(/DATABASE_CONNECT_TIMEOUT_MS/);

    expect(() =>
      loadAppEnv({
        ...validDevEnv,
        DATABASE_POOL_MAX: '0',
      }),
    ).toThrow(/DATABASE_POOL_MAX/);
  });
});
