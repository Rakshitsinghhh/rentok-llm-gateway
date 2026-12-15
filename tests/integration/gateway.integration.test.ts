import { PassThrough } from 'node:stream';
import pino from 'pino';
import request from 'supertest';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { DEFAULT_MODEL_PRICING, type ModelPriceMap } from '../../src/config/models.js';
import { createDataSource } from '../../src/db/data-source.js';
import { DemoProviderAdapter } from '../../src/providers/demo.js';
import { type ProviderAdapter, ProviderError, type ProviderResult } from '../../src/providers/types.js';
import { GatewayRepository } from '../../src/repositories/gateway-repository.js';
import { KeysRepository } from '../../src/repositories/keys-repository.js';

const dbUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;

if (!dbUrl) {
  throw new Error(
    'TEST_DATABASE_URL or DATABASE_URL must be set to a real PostgreSQL instance for integration tests.',
  );
}

const TEST_PRICING: ModelPriceMap = {
  'nvidia:stub-primary': {
    provider: 'nvidia',
    modelId: 'stub-primary',
    inputUsdPerMillion: '0.20',
    outputUsdPerMillion: '0.80',
    currency: 'USD',
    effectiveDate: '2026-12-14',
    sourceUrl: 'https://example.com/pricing',
    pricingRef: 'test-fixture-v1',
  },
  'groq:stub-fallback': {
    provider: 'groq',
    modelId: 'stub-fallback',
    inputUsdPerMillion: '0.10',
    outputUsdPerMillion: '0.40',
    currency: 'USD',
    effectiveDate: '2026-12-14',
    sourceUrl: 'https://example.com/pricing',
    pricingRef: 'test-fixture-v1',
  },
};

function makeChatBody(content = 'Explain a database index.') {
  return {
    model: 'gateway-chat',
    messages: [{ role: 'user', content }],
    max_tokens: 64,
    temperature: 0.2,
    stream: false,
  };
}

class StubProvider implements ProviderAdapter {
  public calls = 0;
  constructor(
    public readonly name: string,
    public readonly configuredModel: string,
    private readonly handler: (callNumber: number, signal: AbortSignal) => Promise<ProviderResult>,
  ) {}

  async complete(_input: unknown, signal: AbortSignal): Promise<ProviderResult> {
    this.calls += 1;
    return this.handler(this.calls, signal);
  }
}

describe('LLM Gateway PostgreSQL integration tests', () => {
  let dataSource: DataSource;
  let keysRepo: KeysRepository;
  let gatewayRepo: GatewayRepository;

  beforeAll(async () => {
    dataSource = createDataSource({
      databaseUrl: dbUrl,
      ssl: process.env.DATABASE_SSL === 'true',
    });
    await dataSource.initialize();
    await dataSource.runMigrations();
    keysRepo = new KeysRepository(dataSource);
    gatewayRepo = new GatewayRepository(dataSource);
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.destroy();
    }
  });

  beforeEach(async () => {
    await dataSource.query('TRUNCATE TABLE provider_attempts, gateway_requests, virtual_keys CASCADE');
  });

  function buildTestApp(options: {
    primary: ProviderAdapter;
    fallback?: ProviderAdapter | null;
    pricingMap?: ModelPriceMap;
    repo?: GatewayRepository;
    providerTimeoutMs?: number;
    requestDeadlineMs?: number;
  }) {
    const logStream = new PassThrough();
    const logChunks: string[] = [];
    logStream.on('data', (chunk) => logChunks.push(String(chunk)));
    const logger = pino({ level: 'info' }, logStream);

    const app = createApp({
      keysRepo,
      gatewayRepo: options.repo ?? gatewayRepo,
      providerRegistry: {
        primary: options.primary,
        fallback: options.fallback ?? null,
      },
      logger,
      providerTimeoutMs: options.providerTimeoutMs ?? 2000,
      requestDeadlineMs: options.requestDeadlineMs ?? 5000,
      pricingMap: options.pricingMap ?? TEST_PRICING,
    });

    return {
      app,
      getLogs: () => logChunks.join(''),
    };
  }

  it('serves /health, /ready, valid chat completion, and usage accounting', async () => {
    const key = await keysRepo.createKey('valid-test', 5);
    const primary = new StubProvider('nvidia', 'stub-primary', async () => ({
      text: 'An index speeds up lookups.',
      upstreamModel: 'stub-primary',
      returnedModel: 'stub-primary',
      finishReason: 'stop',
      inputTokens: 1000,
      outputTokens: 500,
      upstreamStatus: 200,
    }));

    const { app, getLogs } = buildTestApp({ primary });

    const health = await request(app).get('/health');
    expect(health.status).toBe(200);
    expect(health.headers['x-request-id']).toBeTruthy();

    const ready = await request(app).get('/ready');
    expect(ready.status).toBe(200);

    const chatRes = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${key.rawKey}`)
      .send(makeChatBody('SECRET_PROMPT_CHECK'));

    expect(chatRes.status).toBe(200);
    expect(chatRes.headers['x-request-id']).toBeTruthy();
    expect(chatRes.body.choices[0].message.content).toBe('An index speeds up lookups.');
    expect(chatRes.body.usage).toEqual({
      prompt_tokens: 1000,
      completion_tokens: 500,
      total_tokens: 1500,
    });
    expect(chatRes.body.gateway).toEqual({
      provider: 'nvidia',
      upstream_model: 'stub-primary',
      fallback_used: false,
      accounting_complete: true,
    });
    expect(primary.calls).toBe(1);

    const usageRes = await request(app)
      .get('/v1/usage')
      .set('Authorization', `Bearer ${key.rawKey}`);

    expect(usageRes.status).toBe(200);
    expect(usageRes.body).toEqual({
      key_id: key.id,
      budget_type: 'lifetime_requests',
      limit: 5,
      admitted: 1,
      remaining: 4,
      succeeded: 1,
      failed: 0,
      pending: 0,
      provider_attempts: 1,
      known_input_tokens: 1000,
      known_output_tokens: 500,
      known_estimated_cost_usd: '0.0006000000',
      unknown_cost_attempts: 0,
      unknown_usage_attempts: 0,
      accounting_complete: true,
    });

    const logs = getLogs();
    expect(logs).not.toContain(key.rawKey);
    expect(logs).not.toContain('SECRET_PROMPT_CHECK');
  });

  it('rejects invalid, missing, and revoked keys with 401 and zero provider calls', async () => {
    const key = await keysRepo.createKey('revokable', 5);
    await keysRepo.revokeKey(key.id);

    const primary = new StubProvider('nvidia', 'stub-primary', async () => {
      throw new Error('Must not be called');
    });
    const { app } = buildTestApp({ primary });

    const missingRes = await request(app).post('/v1/chat/completions').send(makeChatBody());
    expect(missingRes.status).toBe(401);
    expect(missingRes.body.error.code).toBe('INVALID_API_KEY');

    const unknownRes = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', 'Bearer llmg_nonexistent_token_123456')
      .send(makeChatBody());
    expect(unknownRes.status).toBe(401);

    const revokedChat = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${key.rawKey}`)
      .send(makeChatBody());
    expect(revokedChat.status).toBe(401);

    const revokedUsage = await request(app)
      .get('/v1/usage')
      .set('Authorization', `Bearer ${key.rawKey}`);
    expect(revokedUsage.status).toBe(401);
    expect(primary.calls).toBe(0);
  });

  it('rejects invalid JSON, schema errors, stream=true, and >64 KiB payloads without consuming budget', async () => {
    const key = await keysRepo.createKey('validation', 2);
    const primary = new StubProvider('nvidia', 'stub-primary', async () => {
      throw new Error('Must not be called');
    });
    const { app } = buildTestApp({ primary });

    const malformedJson = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${key.rawKey}`)
      .set('Content-Type', 'application/json')
      .send('{"model":');
    expect(malformedJson.status).toBe(400);
    expect(malformedJson.body.error.code).toBe('INVALID_REQUEST');

    const streamTrue = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${key.rawKey}`)
      .send({ ...makeChatBody(), stream: true });
    expect(streamTrue.status).toBe(400);

    const oversized = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${key.rawKey}`)
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ model: 'gateway-chat', messages: [{ role: 'user', content: 'x'.repeat(70_000) }] }));
    expect(oversized.status).toBe(413);
    expect(oversized.body.error.code).toBe('PAYLOAD_TOO_LARGE');

    const usage = await request(app).get('/v1/usage').set('Authorization', `Bearer ${key.rawKey}`);
    expect(usage.body.admitted).toBe(0);
    expect(usage.body.remaining).toBe(2);
    expect(primary.calls).toBe(0);
  });

  it('blocks exhausted keys with 429 while keeping /v1/usage readable', async () => {
    const key = await keysRepo.createKey('exhausted', 1);
    const primary = new StubProvider('nvidia', 'stub-primary', async () => ({
      text: 'ok',
      upstreamModel: 'stub-primary',
      returnedModel: 'stub-primary',
      finishReason: 'stop',
      inputTokens: 10,
      outputTokens: 5,
      upstreamStatus: 200,
    }));
    const { app } = buildTestApp({ primary });

    const first = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${key.rawKey}`)
      .send(makeChatBody());
    expect(first.status).toBe(200);

    const second = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${key.rawKey}`)
      .send(makeChatBody());
    expect(second.status).toBe(429);
    expect(second.body.error.code).toBe('BUDGET_EXCEEDED');
    expect(primary.calls).toBe(1);

    const usage = await request(app).get('/v1/usage').set('Authorization', `Bearer ${key.rawKey}`);
    expect(usage.status).toBe(200);
    expect(usage.body.admitted).toBe(1);
    expect(usage.body.remaining).toBe(0);
  });

  it('enforces exact atomic admission for 2 concurrent requests when limit=1', async () => {
    const key = await keysRepo.createKey('concurrent-1', 1);
    const primary = new StubProvider('nvidia', 'stub-primary', async () => {
      await new Promise((r) => setTimeout(r, 50));
      return {
        text: 'Winner',
        upstreamModel: 'stub-primary',
        returnedModel: 'stub-primary',
        finishReason: 'stop',
        inputTokens: 10,
        outputTokens: 5,
        upstreamStatus: 200,
      };
    });
    const { app } = buildTestApp({ primary });

    const [r1, r2] = await Promise.all([
      request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key.rawKey}`)
        .send(makeChatBody()),
      request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key.rawKey}`)
        .send(makeChatBody()),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 429]);
    expect(primary.calls).toBe(1);

    const dbRows = await dataSource.query<Array<{ requests_admitted: number }>>(
      'SELECT requests_admitted FROM virtual_keys WHERE id = $1',
      [key.id],
    );
    expect(dbRows[0]?.requests_admitted).toBe(1);

    const reqRows = await dataSource.query<Array<{ count: string }>>(
      'SELECT COUNT(*)::text AS count FROM gateway_requests WHERE key_id = $1',
      [key.id],
    );
    expect(Number(reqRows[0]?.count)).toBe(1);
  });

  it('enforces exact atomic admission for 20 parallel requests when limit=5', async () => {
    const key = await keysRepo.createKey('concurrent-5', 5);
    const primary = new StubProvider('nvidia', 'stub-primary', async () => {
      await new Promise((r) => setTimeout(r, 30));
      return {
        text: 'Admitted',
        upstreamModel: 'stub-primary',
        returnedModel: 'stub-primary',
        finishReason: 'stop',
        inputTokens: 10,
        outputTokens: 2,
        upstreamStatus: 200,
      };
    });
    const { app } = buildTestApp({ primary });

    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        request(app)
          .post('/v1/chat/completions')
          .set('Authorization', `Bearer ${key.rawKey}`)
          .send(makeChatBody()),
      ),
    );

    const okCount = responses.filter((r) => r.status === 200).length;
    const rejectedCount = responses.filter((r) => r.status === 429).length;
    expect(okCount).toBe(5);
    expect(rejectedCount).toBe(15);
    expect(primary.calls).toBe(5);

    const usage = await request(app).get('/v1/usage').set('Authorization', `Bearer ${key.rawKey}`);
    expect(usage.body.admitted).toBe(5);
    expect(usage.body.remaining).toBe(0);
    expect(usage.body.succeeded).toBe(5);
  });

  it('isolates counters and usage between distinct keys', async () => {
    const keyA = await keysRepo.createKey('key-a', 3);
    const keyB = await keysRepo.createKey('key-b', 4);
    const primary = new StubProvider('nvidia', 'stub-primary', async () => ({
      text: 'ok',
      upstreamModel: 'stub-primary',
      returnedModel: 'stub-primary',
      finishReason: 'stop',
      inputTokens: 10,
      outputTokens: 5,
      upstreamStatus: 200,
    }));
    const { app } = buildTestApp({ primary });

    await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${keyA.rawKey}`)
      .send(makeChatBody());

    const usageA = await request(app).get('/v1/usage').set('Authorization', `Bearer ${keyA.rawKey}`);
    const usageB = await request(app).get('/v1/usage').set('Authorization', `Bearer ${keyB.rawKey}`);

    expect(usageA.body.admitted).toBe(1);
    expect(usageB.body.admitted).toBe(0);
    expect(usageB.body.limit).toBe(4);
  });

  it('rolls back requests_admitted if gateway_requests insert fails', async () => {
    const key = await keysRepo.createKey('rollback-test', 2);
    const primary = new StubProvider('nvidia', 'stub-primary', async () => {
      throw new Error('Must not be called');
    });
    const { app } = buildTestApp({ primary });

    await dataSource.query(`
      CREATE OR REPLACE FUNCTION fail_gateway_insert() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'injected insert failure';
      END;
      $$ LANGUAGE plpgsql;
    `);
    await dataSource.query(`
      CREATE TRIGGER trg_fail_gateway_insert
      BEFORE INSERT ON gateway_requests
      FOR EACH ROW EXECUTE FUNCTION fail_gateway_insert();
    `);

    try {
      const res = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${key.rawKey}`)
        .send(makeChatBody());

      expect(res.status).toBe(503);
      expect(primary.calls).toBe(0);

      const dbRows = await dataSource.query<Array<{ requests_admitted: number }>>(
        'SELECT requests_admitted FROM virtual_keys WHERE id = $1',
        [key.id],
      );
      expect(dbRows[0]?.requests_admitted).toBe(0);
    } finally {
      await dataSource.query('DROP TRIGGER IF EXISTS trg_fail_gateway_insert ON gateway_requests');
      await dataSource.query('DROP FUNCTION IF EXISTS fail_gateway_insert');
    }
  });

  it('handles fallback once on 429/5xx/timeout, fails fast on 401, and handles double failure', async () => {
    const key = await keysRepo.createKey('resilience', 10);

    // 1. Primary 429 -> fallback succeeds
    const primary429 = new StubProvider('nvidia', 'stub-primary', async () => {
      throw new ProviderError({
        kind: 'rate_limit',
        retryable: true,
        upstreamStatus: 429,
        sanitizedCode: 'UPSTREAM_RATE_LIMIT',
        message: '429',
      });
    });
    const fallbackOk = new StubProvider('groq', 'stub-fallback', async () => ({
      text: 'Served by fallback',
      upstreamModel: 'stub-fallback',
      returnedModel: 'stub-fallback',
      finishReason: 'stop',
      inputTokens: 100,
      outputTokens: 50,
      upstreamStatus: 200,
    }));

    const app1 = buildTestApp({ primary: primary429, fallback: fallbackOk }).app;
    const fbRes = await request(app1)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${key.rawKey}`)
      .send(makeChatBody());

    expect(fbRes.status).toBe(200);
    expect(fbRes.body.gateway.fallback_used).toBe(true);
    expect(fbRes.body.gateway.accounting_complete).toBe(false);
    expect(primary429.calls).toBe(1);
    expect(fallbackOk.calls).toBe(1);

    // 2. Primary 401 -> 502 fail-fast, no fallback
    const primary401 = new StubProvider('nvidia', 'stub-primary', async () => {
      throw new ProviderError({
        kind: 'config_or_client',
        retryable: false,
        upstreamStatus: 401,
        sanitizedCode: 'UPSTREAM_HTTP_401',
        message: 'RAW_UPSTREAM_SECRET_LEAK',
      });
    });
    const fallbackUnused = new StubProvider('groq', 'stub-fallback', async () => {
      throw new Error('Should not run');
    });
    const app2 = buildTestApp({ primary: primary401, fallback: fallbackUnused }).app;
    const failFastRes = await request(app2)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${key.rawKey}`)
      .send(makeChatBody());

    expect(failFastRes.status).toBe(502);
    expect(failFastRes.body.error.code).toBe('UPSTREAM_FAILURE');
    expect(JSON.stringify(failFastRes.body)).not.toContain('RAW_UPSTREAM_SECRET_LEAK');
    expect(fallbackUnused.calls).toBe(0);

    // 3. Both fail -> 503 terminal, max 2 attempts
    const primary503 = new StubProvider('nvidia', 'stub-primary', async () => {
      throw new ProviderError({
        kind: 'upstream_5xx',
        retryable: true,
        upstreamStatus: 503,
        sanitizedCode: 'UPSTREAM_HTTP_503',
        message: '503',
      });
    });
    const fallbackTimeout = new StubProvider('groq', 'stub-fallback', async () => {
      throw new ProviderError({
        kind: 'timeout',
        retryable: true,
        upstreamStatus: null,
        sanitizedCode: 'UPSTREAM_TIMEOUT',
        message: 'timeout',
      });
    });
    const app3 = buildTestApp({ primary: primary503, fallback: fallbackTimeout }).app;
    const bothFailRes = await request(app3)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${key.rawKey}`)
      .send(makeChatBody());

    expect(bothFailRes.status).toBe(504);
    expect(primary503.calls).toBe(1);
    expect(fallbackTimeout.calls).toBe(1);

    const usage = await request(app3).get('/v1/usage').set('Authorization', `Bearer ${key.rawKey}`);
    expect(usage.body.admitted).toBe(3);
    expect(usage.body.succeeded).toBe(1);
    expect(usage.body.failed).toBe(2);
    expect(usage.body.provider_attempts).toBe(5);
  });

  it('tracks missing usage/price as null and preserves historic rate snapshots', async () => {
    const key = await keysRepo.createKey('accounting', 5);

    const missingUsageProvider = new StubProvider('nvidia', 'stub-primary', async () => ({
      text: 'No usage returned',
      upstreamModel: 'stub-primary',
      returnedModel: 'stub-primary',
      finishReason: 'stop',
      inputTokens: null,
      outputTokens: null,
      upstreamStatus: 200,
    }));
    const appMissing = buildTestApp({ primary: missingUsageProvider }).app;
    const res1 = await request(appMissing)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${key.rawKey}`)
      .send(makeChatBody());

    expect(res1.status).toBe(200);
    expect(res1.body.usage).toBeNull();
    expect(res1.body.gateway.accounting_complete).toBe(false);

    // Second call with known usage and snapshot pricing
    const pricedProvider = new StubProvider('nvidia', 'stub-primary', async () => ({
      text: 'Priced response',
      upstreamModel: 'stub-primary',
      returnedModel: 'stub-primary',
      finishReason: 'stop',
      inputTokens: 1000,
      outputTokens: 500,
      upstreamStatus: 200,
    }));
    const appPriced = buildTestApp({ primary: pricedProvider }).app;
    const res2 = await request(appPriced)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${key.rawKey}`)
      .send(makeChatBody());
    expect(res2.status).toBe(200);

    // Mutate pricing map on a new app instance; historic row cost must stay 0.0006000000
    const updatedPricing: ModelPriceMap = {
      'nvidia:stub-primary': {
        ...TEST_PRICING['nvidia:stub-primary']!,
        inputUsdPerMillion: '5.00',
        outputUsdPerMillion: '10.00',
        pricingRef: 'test-fixture-v2',
      },
    };
    const appRepriced = buildTestApp({ primary: pricedProvider, pricingMap: updatedPricing }).app;
    const usage = await request(appRepriced)
      .get('/v1/usage')
      .set('Authorization', `Bearer ${key.rawKey}`);

    expect(usage.body.known_estimated_cost_usd).toBe('0.0006000000');
    expect(usage.body.unknown_usage_attempts).toBe(1);
    expect(usage.body.unknown_cost_attempts).toBe(1);
    expect(usage.body.accounting_complete).toBe(false);
  });

  it('returns 503 on DB outage before call or during finalization, and keeps state across restart', async () => {
    const key = await keysRepo.createKey('outage-restart', 5);
    const primary = new StubProvider('nvidia', 'stub-primary', async () => ({
      text: 'Hello',
      upstreamModel: 'stub-primary',
      returnedModel: 'stub-primary',
      finishReason: 'stop',
      inputTokens: 10,
      outputTokens: 5,
      upstreamStatus: 200,
    }));

    // 1. Simulated DB failure before call (at admission)
    const failingAdmissionRepo = new GatewayRepository(dataSource);
    failingAdmissionRepo.admitRequest = async () => {
      throw new Error('simulated DB down');
    };
    const appBeforeOutage = buildTestApp({ primary, repo: failingAdmissionRepo }).app;
    const beforeOutageRes = await request(appBeforeOutage)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${key.rawKey}`)
      .send(makeChatBody());
    expect(beforeOutageRes.status).toBe(503);
    expect(primary.calls).toBe(0);

    // 2. Simulated DB failure during attempt finalization
    const failingFinalizeRepo = new GatewayRepository(dataSource);
    failingFinalizeRepo.finalizeRequestWithAttempt = async () => {
      throw new Error('simulated DB down after provider');
    };
    const fallbackUnused = new StubProvider('groq', 'stub-fallback', async () => {
      throw new Error('Must not call fallback on DB error');
    });
    const appPostOutage = buildTestApp({
      primary,
      fallback: fallbackUnused,
      repo: failingFinalizeRepo,
    }).app;
    const postOutageRes = await request(appPostOutage)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${key.rawKey}`)
      .send(makeChatBody());

    expect(postOutageRes.status).toBe(503);
    expect(primary.calls).toBe(1);
    expect(fallbackUnused.calls).toBe(0);

    // 3. Simulated server restart (fresh app instance on same DB)
    const primaryAfterRestart = new StubProvider('nvidia', 'stub-primary', async () => {
      throw new Error('Should not replay pending request');
    });
    const appRestarted = buildTestApp({ primary: primaryAfterRestart }).app;
    const usage = await request(appRestarted)
      .get('/v1/usage')
      .set('Authorization', `Bearer ${key.rawKey}`);

    expect(usage.status).toBe(200);
    expect(usage.body.admitted).toBe(1);
    expect(usage.body.pending).toBe(1);
    expect(usage.body.accounting_complete).toBe(false);
    expect(primaryAfterRestart.calls).toBe(0);
  });

  it('accurately reports revokeKey statuses and rejects revoked keys inside admitRequest', async () => {
    const key = await keysRepo.createKey('revoke-regression', 5);

    const firstRevoke = await keysRepo.revokeKey(key.id);
    expect(firstRevoke).toEqual({ status: 'revoked' });

    const secondRevoke = await keysRepo.revokeKey(key.id);
    expect(secondRevoke).toEqual({ status: 'already_revoked' });

    const missingRevoke = await keysRepo.revokeKey('00000000-0000-0000-0000-000000000000');
    expect(missingRevoke).toEqual({ status: 'not_found' });

    const directAdmission = await gatewayRepo.admitRequest(
      key.id,
      '11111111-1111-1111-1111-111111111111',
      'gateway-chat',
    );
    expect(directAdmission).toEqual({ admitted: false, reason: 'inactive_or_missing' });

    const reqRows = await dataSource.query<Array<{ count: string }>>(
      'SELECT COUNT(*)::text AS count FROM gateway_requests WHERE key_id = $1',
      [key.id],
    );
    expect(Number(reqRows[0]?.count)).toBe(0);
  });

  it('preserves known tokens and estimated cost in PostgreSQL when visible completion fails', async () => {
    const key = await keysRepo.createKey('failed-known-cost', 5);
    const groqReasoningExhausted = new StubProvider('groq', 'openai/gpt-oss-20b', async () => {
      throw new ProviderError({
        kind: 'incomplete_output',
        retryable: true,
        upstreamStatus: 200,
        sanitizedCode: 'UPSTREAM_EMPTY_COMPLETION_LENGTH',
        message: 'Token allowance exhausted on reasoning',
        inputTokens: 82,
        outputTokens: 512,
        returnedModel: 'openai/gpt-oss-20b',
        finishReason: 'length',
      });
    });

    const { app } = buildTestApp({
      primary: groqReasoningExhausted,
      pricingMap: DEFAULT_MODEL_PRICING,
    });

    const chatRes = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${key.rawKey}`)
      .send(makeChatBody());

    expect(chatRes.status).toBe(502);
    expect(chatRes.body.error.code).toBe('UPSTREAM_FAILURE');

    // (82 * 0.17 + 512 * 0.36) / 1,000,000 = 0.0001982600
    const usageRes = await request(app)
      .get('/v1/usage')
      .set('Authorization', `Bearer ${key.rawKey}`);

    expect(usageRes.status).toBe(200);
    expect(usageRes.body).toMatchObject({
      limit: 5,
      admitted: 1,
      remaining: 4,
      succeeded: 0,
      failed: 1,
      pending: 0,
      provider_attempts: 1,
      known_input_tokens: 82,
      known_output_tokens: 512,
      known_estimated_cost_usd: '0.0001982600',
      unknown_cost_attempts: 0,
      unknown_usage_attempts: 0,
      accounting_complete: true,
    });
  });

  it('preserves known attempt-1 tokens and cost across fallback without double-counting requests', async () => {
    const key = await keysRepo.createKey('fallback-known-cost', 5);
    const primaryEmptyLength = new StubProvider('groq', 'openai/gpt-oss-20b', async () => {
      throw new ProviderError({
        kind: 'incomplete_output',
        retryable: true,
        upstreamStatus: 200,
        sanitizedCode: 'UPSTREAM_EMPTY_COMPLETION_LENGTH',
        message: 'Exhausted tokens on reasoning',
        inputTokens: 82,
        outputTokens: 512,
        returnedModel: 'openai/gpt-oss-20b',
        finishReason: 'length',
      });
    });
    const fallbackSuccess = new StubProvider('nvidia', 'stub-primary', async () => ({
      text: 'Recovered by fallback.',
      upstreamModel: 'stub-primary',
      returnedModel: 'stub-primary',
      finishReason: 'stop',
      inputTokens: 100,
      outputTokens: 50,
      upstreamStatus: 200,
    }));

    const combinedPricing: ModelPriceMap = {
      ...DEFAULT_MODEL_PRICING,
      ...TEST_PRICING,
    };

    const { app } = buildTestApp({
      primary: primaryEmptyLength,
      fallback: fallbackSuccess,
      pricingMap: combinedPricing,
    });

    const chatRes = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${key.rawKey}`)
      .send(makeChatBody());

    expect(chatRes.status).toBe(200);
    expect(chatRes.body.gateway.fallback_used).toBe(true);
    expect(chatRes.body.gateway.accounting_complete).toBe(true);

    // Attempt 1: 0.0001982600, Attempt 2: (100*0.20 + 50*0.80)/1e6 = 0.0000600000 -> total 0.0002582600
    const usageRes = await request(app)
      .get('/v1/usage')
      .set('Authorization', `Bearer ${key.rawKey}`);

    expect(usageRes.status).toBe(200);
    expect(usageRes.body).toMatchObject({
      admitted: 1,
      succeeded: 1,
      failed: 0,
      provider_attempts: 2,
      known_input_tokens: 182,
      known_output_tokens: 562,
      known_estimated_cost_usd: '0.0002582600',
      unknown_cost_attempts: 0,
      unknown_usage_attempts: 0,
      accounting_complete: true,
    });
  });

  it('enforces real auth, simulated zero-cost accounting, and 429 budgets in demo mode', async () => {
    const key = await keysRepo.createKey('demo-mode-integration', 1);
    const { app } = buildTestApp({
      primary: new DemoProviderAdapter(),
      pricingMap: DEFAULT_MODEL_PRICING,
    });

    const unauth = await request(app).post('/v1/chat/completions').send(makeChatBody());
    expect(unauth.status).toBe(401);

    const ok = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${key.rawKey}`)
      .send(makeChatBody('Explain database transactions.'));
    expect(ok.status).toBe(200);
    expect(ok.body.choices[0].message.content).toContain('[DEMO MODE - SIMULATED RESPONSE]');
    expect(ok.body.gateway).toEqual({
      provider: 'demo',
      upstream_model: 'demo-local-v1',
      fallback_used: false,
      accounting_complete: true,
    });

    const exhausted = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${key.rawKey}`)
      .send(makeChatBody());
    expect(exhausted.status).toBe(429);

    const usage = await request(app).get('/v1/usage').set('Authorization', `Bearer ${key.rawKey}`);
    expect(usage.status).toBe(200);
    expect(usage.body.admitted).toBe(1);
    expect(usage.body.remaining).toBe(0);
    expect(usage.body.known_estimated_cost_usd).toBe('0.0000000000');
  });
});
