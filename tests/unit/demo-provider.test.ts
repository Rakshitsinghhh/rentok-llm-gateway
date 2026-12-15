import { describe, expect, it } from 'vitest';
import { loadAppEnv } from '../../src/config/env.js';
import { DEFAULT_MODEL_PRICING } from '../../src/config/models.js';
import { DEFAULT_DEMO_MODEL, DemoProviderAdapter } from '../../src/providers/demo.js';
import { createProviderRegistry } from '../../src/providers/registry.js';
import { calculateAttemptAccounting } from '../../src/services/pricing.js';

describe('credential-free local demo mode', () => {
  it('loads dev env with PRIMARY_PROVIDER=demo without any API key or base URL', () => {
    const env = loadAppEnv({
      NODE_ENV: 'development',
      DATABASE_URL: 'postgresql://postgres:pw@localhost:5432/llm_gateway',
      PRIMARY_PROVIDER: 'demo',
    });

    expect(env.PRIMARY_PROVIDER).toBe('demo');
    expect(env.PRIMARY_MODEL).toBe(DEFAULT_DEMO_MODEL);

    const registry = createProviderRegistry(env);
    expect(registry.primary).toBeInstanceOf(DemoProviderAdapter);
    expect(registry.primary.name).toBe('demo');
    expect(registry.primary.configuredModel).toBe('demo-local-v1');
    expect(registry.fallback).toBeNull();
  });

  it('rejects PRIMARY_PROVIDER=demo when NODE_ENV=production', () => {
    expect(() =>
      loadAppEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://postgres:pw@db.example.com:5432/llm_gateway',
        PRIMARY_PROVIDER: 'demo',
      }),
    ).toThrow(/not allowed when NODE_ENV=production/i);

    expect(() =>
      createProviderRegistry({
        NODE_ENV: 'production',
        PORT: 3000,
        DOCS_ENABLED: true,
        DATABASE_URL: 'postgresql://postgres:pw@db.example.com:5432/llm_gateway',
        DATABASE_SSL: true,
        DATABASE_POOL_MAX: 5,
        DATABASE_CONNECT_TIMEOUT_MS: 30000,
        DATABASE_STATEMENT_TIMEOUT_MS: 15000,
        LOG_LEVEL: 'info',
        PRIMARY_PROVIDER: 'demo',
        PRIMARY_BASE_URL: '',
        PRIMARY_API_KEY: '',
        PRIMARY_MODEL: 'demo-local-v1',
        FALLBACK_ENABLED: false,
        FALLBACK_PROVIDER: 'groq',
        FALLBACK_BASE_URL: '',
        FALLBACK_API_KEY: '',
        FALLBACK_MODEL: '',
        PROVIDER_TIMEOUT_MS: 15000,
        REQUEST_DEADLINE_MS: 35000,
      }),
    ).toThrow(/Demo provider cannot be enabled in production/i);
  });

  it('returns clearly labeled simulated text, synthetic tokens, and zero external cost', async () => {
    const adapter = new DemoProviderAdapter();
    const res = await adapter.complete(
      {
        messages: [{ role: 'user', content: 'Explain database transactions.' }],
        maxTokens: 128,
        temperature: 0.2,
      },
      new AbortController().signal,
    );

    expect(res.text).toContain('[DEMO MODE - SIMULATED RESPONSE]');
    expect(res.upstreamModel).toBe('demo-local-v1');
    expect(res.inputTokens).toBeGreaterThan(0);
    expect(res.outputTokens).toBeGreaterThan(0);

    const accounting = calculateAttemptAccounting({
      inputTokens: res.inputTokens,
      outputTokens: res.outputTokens,
      pricing: DEFAULT_MODEL_PRICING['demo:demo-local-v1'] ?? null,
    });
    expect(accounting.estimatedCostUsd).toBe('0.0000000000');
    expect(accounting.pricingRef).toBe('local-demo-simulated-zero-usd');
  });
});
