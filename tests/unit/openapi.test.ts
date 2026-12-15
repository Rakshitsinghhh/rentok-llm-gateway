import { validate as validateOpenApi } from '@readme/openapi-parser';
import pino from 'pino';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { DEFAULT_MODEL_PRICING, PUBLIC_MODEL_ALIAS } from '../../src/config/models.js';
import { buildOpenApiSpec, GATEWAY_API_VERSION } from '../../src/docs/openapi.js';
import type { ProviderAdapter } from '../../src/providers/types.js';
import type { GatewayRepository } from '../../src/repositories/gateway-repository.js';
import {
  DEFAULT_MAX_TOKENS,
  DEFAULT_TEMPERATURE,
  MAX_MAX_TOKENS,
  MAX_MESSAGES,
  MAX_TEMPERATURE,
  MIN_MAX_TOKENS,
  MIN_MESSAGES,
  MIN_TEMPERATURE,
} from '../../src/schemas/chat.js';

function makeTestApp(docsEnabled = true) {
  let providerCalls = 0;
  let admitCalls = 0;

  const stubProvider: ProviderAdapter = {
    name: 'stub',
    configuredModel: 'stub-model',
    async complete() {
      providerCalls += 1;
      throw new Error('Provider must not be called by documentation endpoints');
    },
  };

  const fakeRepo = {
    checkReadiness: async () => true,
    admitRequest: async () => {
      admitCalls += 1;
      throw new Error('Admission must not be called by documentation endpoints');
    },
  } as unknown as GatewayRepository;

  const app = createApp({
    keysRepo: { findActiveByHash: async () => null },
    gatewayRepo: fakeRepo,
    providerRegistry: { primary: stubProvider, fallback: null },
    logger: pino({ level: 'silent' }),
    providerTimeoutMs: 2000,
    requestDeadlineMs: 5000,
    pricingMap: DEFAULT_MODEL_PRICING,
    docsEnabled,
  });

  return {
    app,
    getProviderCalls: () => providerCalls,
    getAdmitCalls: () => admitCalls,
  };
}

describe('OpenAPI 3.1 specification and Swagger UI', () => {
  it('validates against @readme/openapi-parser as an OpenAPI 3.1 document', async () => {
    const spec = buildOpenApiSpec();
    const cloned = structuredClone(spec) as unknown as Parameters<typeof validateOpenApi>[0];
    const validated = await validateOpenApi(cloned);
    if (!validated.valid) {
      throw new Error(`OpenAPI validation failed: ${JSON.stringify(validated.errors)}`);
    }
    expect(validated.valid).toBe(true);
    expect(validated.warnings).toEqual([]);
    expect(validated.specification).toBe('OpenAPI');
    expect(spec.info.title).toBe('RentOk Minimal LLM Gateway');
    expect(spec.info.version).toBe(GATEWAY_API_VERSION);
  });

  it('documents all endpoints, auth boundaries, and exact Zod schema constraints', () => {
    const spec = buildOpenApiSpec();

    expect(spec.openapi).toBe('3.1.0');
    expect(spec.servers).toEqual([{ url: '/', description: 'Current gateway origin' }]);
    expect(Object.keys(spec.paths).sort()).toEqual([
      '/health',
      '/ready',
      '/v1/chat/completions',
      '/v1/usage',
    ]);

    expect(spec.components.securitySchemes.VirtualApiKey).toMatchObject({
      type: 'http',
      scheme: 'bearer',
    });
    expect(spec.paths['/health'].get.security).toEqual([]);
    expect(spec.paths['/ready'].get.security).toEqual([]);
    expect(spec.paths['/v1/chat/completions'].post.security).toEqual([{ VirtualApiKey: [] }]);
    expect(spec.paths['/v1/usage'].get.security).toEqual([{ VirtualApiKey: [] }]);

    const reqProps = spec.components.schemas.ChatCompletionRequest.properties;
    expect(reqProps.model.const).toBe(PUBLIC_MODEL_ALIAS);
    expect(reqProps.messages.minItems).toBe(MIN_MESSAGES);
    expect(reqProps.messages.maxItems).toBe(MAX_MESSAGES);
    expect(reqProps.max_tokens.minimum).toBe(MIN_MAX_TOKENS);
    expect(reqProps.max_tokens.maximum).toBe(MAX_MAX_TOKENS);
    expect(reqProps.max_tokens.default).toBe(DEFAULT_MAX_TOKENS);
    expect(reqProps.temperature.minimum).toBe(MIN_TEMPERATURE);
    expect(reqProps.temperature.maximum).toBe(MAX_TEMPERATURE);
    expect(reqProps.temperature.default).toBe(DEFAULT_TEMPERATURE);
    expect(reqProps.stream.const).toBe(false);
    expect(spec.components.schemas.ChatUsage.type).toEqual(['object', 'null']);
  });

  it('serves /openapi.json and /docs locally without calling providers or consuming budget', async () => {
    const { app, getProviderCalls, getAdmitCalls } = makeTestApp(true);

    const jsonRes = await request(app).get('/openapi.json');
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers['x-request-id']).toBeTruthy();
    expect(jsonRes.body.openapi).toBe('3.1.0');
    const serializedSpec = JSON.stringify(jsonRes.body);
    expect(serializedSpec).not.toMatch(/llmg_[A-Za-z0-9_-]{10,}/);
    expect(serializedSpec).not.toMatch(/gsk_|nvapi-/);

    const docsRes = await request(app).get('/docs/');
    expect(docsRes.status).toBe(200);
    expect(docsRes.headers['content-type']).toMatch(/text\/html/);
    expect(docsRes.text).toContain('swagger-ui');
    expect(docsRes.text).not.toContain('cdn.jsdelivr.net');
    expect(docsRes.text).not.toContain('unpkg.com');

    const initJs = await request(app).get('/docs/swagger-ui-init.js');
    expect(initJs.status).toBe(200);
    expect(initJs.text).toMatch(/"persistAuthorization":\s*false/);
    expect(initJs.text).toMatch(/"validatorUrl":\s*null/);
    expect(initJs.text).toMatch(/"queryConfigEnabled":\s*false/);

    const bundleJs = await request(app).get('/docs/swagger-ui-bundle.js');
    expect(bundleJs.status).toBe(200);

    expect(getProviderCalls()).toBe(0);
    expect(getAdmitCalls()).toBe(0);
  });

  it('redirects GET / to /docs/ when docs are enabled and returns 404 when disabled', async () => {
    const enabled = makeTestApp(true);
    const rootEnabled = await request(enabled.app).get('/');
    expect(rootEnabled.status).toBe(302);
    expect(rootEnabled.headers.location).toBe('/docs/');
    expect(enabled.getProviderCalls()).toBe(0);
    expect(enabled.getAdmitCalls()).toBe(0);

    const disabled = makeTestApp(false);
    const rootDisabled = await request(disabled.app).get('/');
    const jsonRes = await request(disabled.app).get('/openapi.json');
    const docsRes = await request(disabled.app).get('/docs/');
    expect(rootDisabled.status).toBe(404);
    expect(jsonRes.status).toBe(404);
    expect(docsRes.status).toBe(404);
  });
});
