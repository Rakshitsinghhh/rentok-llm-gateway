import { PassThrough } from 'node:stream';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import type { ModelPriceMap } from '../../src/config/models.js';
import { GatewayHttpError } from '../../src/lib/errors.js';
import { type ProviderAdapter, ProviderError } from '../../src/providers/types.js';
import type {
  AdmissionResult,
  FinalizeRequestParams,
  FinishAttemptFields,
  GatewayRepository,
  StartAttemptParams,
} from '../../src/repositories/gateway-repository.js';
import { GatewayService } from '../../src/services/gateway.js';

const testPricing: ModelPriceMap = {
  'nvidia:test-primary': {
    provider: 'nvidia',
    modelId: 'test-primary',
    inputUsdPerMillion: '0.20',
    outputUsdPerMillion: '0.80',
    currency: 'USD',
    effectiveDate: '2026-12-14',
    sourceUrl: 'https://example.com/pricing',
    pricingRef: 'test-v1',
  },
  'groq:test-fallback': {
    provider: 'groq',
    modelId: 'test-fallback',
    inputUsdPerMillion: '0.10',
    outputUsdPerMillion: '0.40',
    currency: 'USD',
    effectiveDate: '2026-12-14',
    sourceUrl: 'https://example.com/pricing',
    pricingRef: 'test-v1',
  },
};

function makeFakeRepo(overrides: Partial<GatewayRepository> = {}): GatewayRepository {
  return {
    checkReadiness: async () => true,
    admitRequest: async (): Promise<AdmissionResult> => ({ admitted: true }),
    startAttempt: async (params: StartAttemptParams) => `att-${params.attemptNo}`,
    finishAttemptOnly: async (_fields: FinishAttemptFields) => undefined,
    finalizeRequestWithAttempt: async (_params: FinalizeRequestParams) => undefined,
    finalizeRequestWithoutAttempt: async () => undefined,
    getKeyUsage: async () => null,
    ...overrides,
  } as unknown as GatewayRepository;
}

function makeSilentLogger() {
  const stream = new PassThrough();
  const chunks: string[] = [];
  stream.on('data', (chunk) => chunks.push(String(chunk)));
  const logger = pino({ level: 'info' }, stream);
  return { logger, getLogs: () => chunks.join('') };
}

const samplePayload = {
  model: 'gateway-chat' as const,
  messages: [{ role: 'user' as const, content: 'SUPER_SECRET_USER_PROMPT_TEXT' }],
  max_tokens: 64,
  temperature: 0.2,
  stream: false as const,
};

describe('GatewayService fallback and DB failure boundaries', () => {
  it('falls back once on retryable primary error and flags incomplete accounting', async () => {
    let primaryCalls = 0;
    let fallbackCalls = 0;
    const finalized: FinalizeRequestParams[] = [];

    const primary: ProviderAdapter = {
      name: 'nvidia',
      configuredModel: 'test-primary',
      async complete() {
        primaryCalls += 1;
        throw new ProviderError({
          kind: 'rate_limit',
          retryable: true,
          upstreamStatus: 429,
          sanitizedCode: 'UPSTREAM_RATE_LIMIT',
          message: 'Rate limited',
        });
      },
    };
    const fallback: ProviderAdapter = {
      name: 'groq',
      configuredModel: 'test-fallback',
      async complete() {
        fallbackCalls += 1;
        return {
          text: 'Fallback answer',
          upstreamModel: 'test-fallback',
          returnedModel: 'test-fallback',
          finishReason: 'stop',
          inputTokens: 20,
          outputTokens: 10,
          upstreamStatus: 200,
        };
      },
    };

    const repo = makeFakeRepo({
      finalizeRequestWithAttempt: async (p) => {
        finalized.push(p);
      },
    });

    const { logger, getLogs } = makeSilentLogger();
    const service = new GatewayService(
      repo,
      { primary, fallback },
      { providerTimeoutMs: 2000, requestDeadlineMs: 5000, pricingMap: testPricing },
      logger,
    );

    const response = await service.completeChat({
      requestId: 'req-1',
      keyId: 'key-1',
      payload: samplePayload,
    });

    expect(primaryCalls).toBe(1);
    expect(fallbackCalls).toBe(1);
    expect(response.gateway.provider).toBe('groq');
    expect(response.gateway.fallback_used).toBe(true);
    expect(response.gateway.accounting_complete).toBe(false);
    expect(finalized[0]?.finalAttemptNo).toBe(2);
    expect(getLogs()).not.toContain('SUPER_SECRET_USER_PROMPT_TEXT');
  });

  it('fails fast with 502 and zero fallback calls on nonretryable 401', async () => {
    let fallbackCalls = 0;
    const primary: ProviderAdapter = {
      name: 'nvidia',
      configuredModel: 'test-primary',
      async complete() {
        throw new ProviderError({
          kind: 'config_or_client',
          retryable: false,
          upstreamStatus: 401,
          sanitizedCode: 'UPSTREAM_HTTP_401',
          message: 'Bad upstream key',
        });
      },
    };
    const fallback: ProviderAdapter = {
      name: 'groq',
      configuredModel: 'test-fallback',
      async complete() {
        fallbackCalls += 1;
        throw new Error('Should not run');
      },
    };

    const { logger } = makeSilentLogger();
    const service = new GatewayService(
      makeFakeRepo(),
      { primary, fallback },
      { providerTimeoutMs: 2000, requestDeadlineMs: 5000, pricingMap: testPricing },
      logger,
    );

    await expect(
      service.completeChat({ requestId: 'req-2', keyId: 'key-1', payload: samplePayload }),
    ).rejects.toMatchObject({ status: 502, code: 'UPSTREAM_FAILURE' } satisfies Partial<GatewayHttpError>);
    expect(fallbackCalls).toBe(0);
  });

  it('does not invoke fallback when finishAttemptOnly DB write fails', async () => {
    let fallbackCalls = 0;
    const primary: ProviderAdapter = {
      name: 'nvidia',
      configuredModel: 'test-primary',
      async complete() {
        throw new ProviderError({
          kind: 'upstream_5xx',
          retryable: true,
          upstreamStatus: 503,
          sanitizedCode: 'UPSTREAM_HTTP_503',
          message: 'Upstream 503',
        });
      },
    };
    const fallback: ProviderAdapter = {
      name: 'groq',
      configuredModel: 'test-fallback',
      async complete() {
        fallbackCalls += 1;
        throw new Error('Should not run');
      },
    };

    const repo = makeFakeRepo({
      finishAttemptOnly: async () => {
        throw new Error('DB connection lost');
      },
    });

    const { logger } = makeSilentLogger();
    const service = new GatewayService(
      repo,
      { primary, fallback },
      { providerTimeoutMs: 2000, requestDeadlineMs: 5000, pricingMap: testPricing },
      logger,
    );

    await expect(
      service.completeChat({ requestId: 'req-3', keyId: 'key-1', payload: samplePayload }),
    ).rejects.toMatchObject({
      status: 503,
      code: 'SERVICE_UNAVAILABLE',
    } satisfies Partial<GatewayHttpError>);
    expect(fallbackCalls).toBe(0);
  });

  it('flags unknown pricing when returned model differs without price entry', async () => {
    const primary: ProviderAdapter = {
      name: 'nvidia',
      configuredModel: 'test-primary',
      async complete() {
        return {
          text: 'Hello',
          upstreamModel: 'test-primary',
          returnedModel: 'unmapped-variant',
          finishReason: 'stop',
          inputTokens: 10,
          outputTokens: 5,
          upstreamStatus: 200,
        };
      },
    };

    const finalized: FinalizeRequestParams[] = [];
    const repo = makeFakeRepo({
      finalizeRequestWithAttempt: async (p) => {
        finalized.push(p);
      },
    });

    const { logger } = makeSilentLogger();
    const service = new GatewayService(
      repo,
      { primary, fallback: null },
      { providerTimeoutMs: 2000, requestDeadlineMs: 5000, pricingMap: testPricing },
      logger,
    );

    const res = await service.completeChat({
      requestId: 'req-4',
      keyId: 'key-1',
      payload: samplePayload,
    });

    expect(res.gateway.accounting_complete).toBe(false);
    expect(finalized[0]?.attempt.estimatedCostUsd).toBeNull();
  });

  it('skips fallback and returns primary error when remaining deadline is insufficient', async () => {
    let fallbackCalls = 0;
    const primary: ProviderAdapter = {
      name: 'nvidia',
      configuredModel: 'test-primary',
      async complete() {
        await new Promise((r) => setTimeout(r, 250));
        throw new ProviderError({
          kind: 'timeout',
          retryable: true,
          upstreamStatus: null,
          sanitizedCode: 'UPSTREAM_TIMEOUT',
          message: 'Primary timed out',
        });
      },
    };
    const fallback: ProviderAdapter = {
      name: 'groq',
      configuredModel: 'test-fallback',
      async complete() {
        fallbackCalls += 1;
        throw new Error('Must not run when deadline headroom is exhausted');
      },
    };

    const { logger } = makeSilentLogger();
    const service = new GatewayService(
      makeFakeRepo(),
      { primary, fallback },
      { providerTimeoutMs: 200, requestDeadlineMs: 280, pricingMap: testPricing },
      logger,
    );

    await expect(
      service.completeChat({ requestId: 'req-5', keyId: 'key-1', payload: samplePayload }),
    ).rejects.toMatchObject({
      status: 504,
      code: 'UPSTREAM_TIMEOUT',
    } satisfies Partial<GatewayHttpError>);
    expect(fallbackCalls).toBe(0);
  });

  it('preserves known usage and estimated cost on incomplete_output failure', async () => {
    const primary: ProviderAdapter = {
      name: 'nvidia',
      configuredModel: 'test-primary',
      async complete() {
        throw new ProviderError({
          kind: 'incomplete_output',
          retryable: true,
          upstreamStatus: 200,
          sanitizedCode: 'UPSTREAM_EMPTY_COMPLETION_LENGTH',
          message: 'Exhausted tokens before visible output',
          inputTokens: 1000,
          outputTokens: 500,
          returnedModel: 'test-primary',
          finishReason: 'length',
        });
      },
    };

    const finalized: FinalizeRequestParams[] = [];
    const repo = makeFakeRepo({
      finalizeRequestWithAttempt: async (p) => {
        finalized.push(p);
      },
    });

    const { logger } = makeSilentLogger();
    const service = new GatewayService(
      repo,
      { primary, fallback: null },
      { providerTimeoutMs: 2000, requestDeadlineMs: 5000, pricingMap: testPricing },
      logger,
    );

    await expect(
      service.completeChat({ requestId: 'req-6', keyId: 'key-1', payload: samplePayload }),
    ).rejects.toMatchObject({
      status: 502,
      code: 'UPSTREAM_FAILURE',
    } satisfies Partial<GatewayHttpError>);

    expect(finalized[0]?.requestStatus).toBe('failed');
    expect(finalized[0]?.attempt.inputTokens).toBe(1000);
    expect(finalized[0]?.attempt.outputTokens).toBe(500);
    expect(finalized[0]?.attempt.estimatedCostUsd).toBe('0.0006000000');
    expect(finalized[0]?.attempt.usageSource).toBe('reported');
  });
});
