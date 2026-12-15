import { createRequire } from 'node:module';
import { PUBLIC_MODEL_ALIAS } from '../config/models.js';
import type { GatewayErrorCode } from '../lib/errors.js';
import {
  CHAT_MESSAGE_ROLES,
  DEFAULT_MAX_TOKENS,
  DEFAULT_TEMPERATURE,
  MAX_MAX_TOKENS,
  MAX_MESSAGES,
  MAX_TEMPERATURE,
  MAX_TOTAL_MESSAGE_CHARS,
  MIN_MAX_TOKENS,
  MIN_MESSAGES,
  MIN_TEMPERATURE,
} from '../schemas/chat.js';

const require = createRequire(import.meta.url);
const pkg = require('../../package.json') as { version: string };

export const GATEWAY_API_VERSION = pkg.version;

function errorResponseRef(
  description: string,
  code: GatewayErrorCode,
  message: string,
) {
  return {
    description,
    headers: {
      'X-Request-Id': {
        $ref: '#/components/headers/XRequestId',
      },
    },
    content: {
      'application/json': {
        schema: {
          $ref: '#/components/schemas/ErrorResponse',
        },
        example: {
          error: {
            code,
            message,
            request_id: '550e8400-e29b-41d4-a716-446655440000',
          },
        },
      },
    },
  };
}

export function buildOpenApiSpec() {
  return {
    openapi: '3.1.0',
    info: {
      title: 'RentOk Minimal LLM Gateway',
      version: GATEWAY_API_VERSION,
      description:
        'A secure, budget-aware LLM gateway providing virtual API keys, atomic request admission, provider fallback and persistent usage and estimated spend accounting.',
    },
    servers: [
      {
        url: '/',
        description: 'Current gateway origin',
      },
    ],
    tags: [
      {
        name: 'System Health',
        description: 'Liveness and database readiness endpoints.',
      },
      {
        name: 'Chat Completions',
        description: 'Authenticated non-streaming LLM chat completion proxy.',
      },
      {
        name: 'Usage and Accounting',
        description: 'Per-key request budget and estimated USD spend reporting.',
      },
    ],
    components: {
      securitySchemes: {
        VirtualApiKey: {
          type: 'http',
          scheme: 'bearer',
          description: 'Gateway-issued virtual API key (format: llmg_<token>; not a JWT).',
        },
      },
      headers: {
        XRequestId: {
          description: 'Server-generated UUID identifying the HTTP request.',
          schema: {
            type: 'string',
            format: 'uuid',
          },
        },
      },
      schemas: {
        HealthResponse: {
          type: 'object',
          additionalProperties: false,
          required: ['status'],
          properties: {
            status: {
              type: 'string',
              const: 'ok',
            },
          },
        },
        ReadyResponse: {
          type: 'object',
          additionalProperties: false,
          required: ['status'],
          properties: {
            status: {
              type: 'string',
              const: 'ready',
            },
          },
        },
        ChatMessage: {
          type: 'object',
          additionalProperties: false,
          required: ['role', 'content'],
          properties: {
            role: {
              type: 'string',
              enum: [...CHAT_MESSAGE_ROLES],
            },
            content: {
              type: 'string',
              minLength: 1,
              description: 'Non-empty message text.',
            },
          },
        },
        ChatCompletionRequest: {
          type: 'object',
          additionalProperties: false,
          required: ['model', 'messages'],
          description:
            'Strict non-streaming text chat subset. Express enforces a 64 KiB (65,536-byte) JSON request body limit. Unknown properties are rejected with 400 INVALID_REQUEST.',
          properties: {
            model: {
              type: 'string',
              const: PUBLIC_MODEL_ALIAS,
              description:
                'Public gateway model alias. Callers always specify gateway-chat; the gateway maps it server-side to the configured upstream provider model.',
            },
            messages: {
              type: 'array',
              minItems: MIN_MESSAGES,
              maxItems: MAX_MESSAGES,
              items: {
                $ref: '#/components/schemas/ChatMessage',
              },
              description: `Ordered conversation messages (${MIN_MESSAGES}–${MAX_MESSAGES} items). Combined character length across all message content fields must not exceed ${MAX_TOTAL_MESSAGE_CHARS} JavaScript string code units (enforced by Zod refinement).`,
            },
            max_tokens: {
              type: 'integer',
              minimum: MIN_MAX_TOKENS,
              maximum: MAX_MAX_TOKENS,
              default: DEFAULT_MAX_TOKENS,
              description: 'Maximum completion tokens requested from the upstream model.',
            },
            temperature: {
              type: 'number',
              minimum: MIN_TEMPERATURE,
              maximum: MAX_TEMPERATURE,
              default: DEFAULT_TEMPERATURE,
              description: 'Sampling temperature in [0, 1].',
            },
            stream: {
              type: 'boolean',
              const: false,
              default: false,
              description: 'Streaming is not supported; stream must be omitted or false.',
            },
          },
        },
        ChatCompletionChoice: {
          type: 'object',
          additionalProperties: false,
          required: ['index', 'message', 'finish_reason'],
          properties: {
            index: {
              type: 'integer',
              const: 0,
            },
            message: {
              type: 'object',
              additionalProperties: false,
              required: ['role', 'content'],
              properties: {
                role: {
                  type: 'string',
                  const: 'assistant',
                },
                content: {
                  type: 'string',
                },
              },
            },
            finish_reason: {
              type: 'string',
            },
          },
        },
        ChatUsage: {
          type: ['object', 'null'],
          additionalProperties: false,
          required: ['prompt_tokens', 'completion_tokens', 'total_tokens'],
          description:
            'Provider-reported token usage, or null when the upstream response omits or returns invalid token counts.',
          properties: {
            prompt_tokens: {
              type: 'integer',
              minimum: 0,
            },
            completion_tokens: {
              type: 'integer',
              minimum: 0,
            },
            total_tokens: {
              type: 'integer',
              minimum: 0,
            },
          },
        },
        GatewayMetadata: {
          type: 'object',
          additionalProperties: false,
          required: ['provider', 'upstream_model', 'fallback_used', 'accounting_complete'],
          properties: {
            provider: {
              type: 'string',
              description: 'Configured upstream provider that served the response (never exposes secrets).',
            },
            upstream_model: {
              type: 'string',
              description:
                'Actual internal upstream model identifier used (distinct from the public gateway-chat alias).',
            },
            fallback_used: {
              type: 'boolean',
              description: 'True when the primary provider failed transiently and the secondary provider served the response.',
            },
            accounting_complete: {
              type: 'boolean',
              description:
                'True only if every attempt for this logical request recorded valid token counts and a verified cost estimate.',
            },
          },
        },
        ChatCompletionResponse: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'object', 'created', 'model', 'choices', 'usage', 'gateway'],
          properties: {
            id: {
              type: 'string',
              format: 'uuid',
              description: 'Server-generated gateway request UUID matching X-Request-Id.',
            },
            object: {
              type: 'string',
              const: 'chat.completion',
            },
            created: {
              type: 'integer',
              description: 'UTC Unix epoch timestamp in seconds.',
            },
            model: {
              type: 'string',
              const: PUBLIC_MODEL_ALIAS,
            },
            choices: {
              type: 'array',
              minItems: 1,
              maxItems: 1,
              items: {
                $ref: '#/components/schemas/ChatCompletionChoice',
              },
            },
            usage: {
              $ref: '#/components/schemas/ChatUsage',
            },
            gateway: {
              $ref: '#/components/schemas/GatewayMetadata',
            },
          },
        },
        UsageSummaryResponse: {
          type: 'object',
          additionalProperties: false,
          required: [
            'key_id',
            'budget_type',
            'limit',
            'admitted',
            'remaining',
            'succeeded',
            'failed',
            'pending',
            'provider_attempts',
            'known_input_tokens',
            'known_output_tokens',
            'known_estimated_cost_usd',
            'unknown_cost_attempts',
            'unknown_usage_attempts',
            'accounting_complete',
          ],
          description:
            'Lifetime request allowance and usage accounting for the authenticated virtual key only. Request budgets cap lifetime admitted requests (not monetary spend). Rejected requests (400/401/413/429) consume zero allowance, whereas admitted requests that fail upstream or during post-provider persistence still consume their admitted unit. provider_attempts may exceed admitted because a retryable primary failure triggers at most one fallback attempt. Unknown cost is represented as null (not zero) in attempt rows and counted in unknown_cost_attempts; known_estimated_cost_usd is a known subtotal and is not guaranteed to equal the provider invoice.',
          properties: {
            key_id: {
              type: 'string',
              format: 'uuid',
            },
            budget_type: {
              type: 'string',
              const: 'lifetime_requests',
            },
            limit: {
              type: 'integer',
              minimum: 0,
            },
            admitted: {
              type: 'integer',
              minimum: 0,
            },
            remaining: {
              type: 'integer',
              minimum: 0,
            },
            succeeded: {
              type: 'integer',
              minimum: 0,
            },
            failed: {
              type: 'integer',
              minimum: 0,
            },
            pending: {
              type: 'integer',
              minimum: 0,
            },
            provider_attempts: {
              type: 'integer',
              minimum: 0,
            },
            known_input_tokens: {
              type: 'integer',
              minimum: 0,
            },
            known_output_tokens: {
              type: 'integer',
              minimum: 0,
            },
            known_estimated_cost_usd: {
              type: 'string',
              pattern: '^\\d+\\.\\d{10}$',
              description: 'Known estimated USD subtotal formatted as a 10-decimal string.',
            },
            unknown_cost_attempts: {
              type: 'integer',
              minimum: 0,
            },
            unknown_usage_attempts: {
              type: 'integer',
              minimum: 0,
            },
            accounting_complete: {
              type: 'boolean',
              description:
                'False if any request is pending, any attempt is still started, or any attempt has unknown usage or cost.',
            },
          },
        },
        ErrorResponse: {
          type: 'object',
          additionalProperties: false,
          required: ['error'],
          properties: {
            error: {
              type: 'object',
              additionalProperties: false,
              required: ['code', 'message', 'request_id'],
              properties: {
                code: {
                  type: 'string',
                  enum: [
                    'INVALID_REQUEST',
                    'INVALID_API_KEY',
                    'PAYLOAD_TOO_LARGE',
                    'BUDGET_EXCEEDED',
                    'UPSTREAM_FAILURE',
                    'SERVICE_UNAVAILABLE',
                    'UPSTREAM_TIMEOUT',
                    'NOT_FOUND',
                    'INTERNAL_ERROR',
                  ],
                },
                message: {
                  type: 'string',
                },
                request_id: {
                  type: 'string',
                },
              },
            },
          },
        },
      },
    },
    paths: {
      '/health': {
        get: {
          tags: ['System Health'],
          summary: 'Liveness probe',
          description: 'Public liveness check confirming the Express process is alive. Does not query PostgreSQL or call an LLM.',
          security: [],
          responses: {
            '200': {
              description: 'Process is alive.',
              headers: {
                'X-Request-Id': {
                  $ref: '#/components/headers/XRequestId',
                },
              },
              content: {
                'application/json': {
                  schema: {
                    $ref: '#/components/schemas/HealthResponse',
                  },
                  example: {
                    status: 'ok',
                  },
                },
              },
            },
          },
        },
      },
      '/ready': {
        get: {
          tags: ['System Health'],
          summary: 'Database readiness probe',
          description: 'Public bounded PostgreSQL readiness check (SELECT 1 with 2s timeout). Makes no LLM call.',
          security: [],
          responses: {
            '200': {
              description: 'PostgreSQL connection is healthy.',
              headers: {
                'X-Request-Id': {
                  $ref: '#/components/headers/XRequestId',
                },
              },
              content: {
                'application/json': {
                  schema: {
                    $ref: '#/components/schemas/ReadyResponse',
                  },
                  example: {
                    status: 'ready',
                  },
                },
              },
            },
            '503': errorResponseRef(
              'PostgreSQL readiness check failed or timed out.',
              'SERVICE_UNAVAILABLE',
              'Database readiness check failed.',
            ),
          },
        },
      },
      '/v1/chat/completions': {
        post: {
          tags: ['Chat Completions'],
          summary: 'Create non-streaming chat completion',
          description:
            'Authenticates the virtual key, validates the strict gateway-chat request body, atomically consumes one lifetime request unit in PostgreSQL, invokes the configured primary upstream provider (with optional single bounded fallback on retryable errors), persists usage/cost accounting, and returns a normalized non-streaming response.',
          security: [{ VirtualApiKey: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  $ref: '#/components/schemas/ChatCompletionRequest',
                },
                example: {
                  model: PUBLIC_MODEL_ALIAS,
                  messages: [
                    { role: 'system', content: 'Answer concisely.' },
                    { role: 'user', content: 'Explain a database index in one sentence.' },
                  ],
                  max_tokens: 128,
                  temperature: 0.2,
                  stream: false,
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Completion succeeded and usage was persisted.',
              headers: {
                'X-Request-Id': {
                  $ref: '#/components/headers/XRequestId',
                },
              },
              content: {
                'application/json': {
                  schema: {
                    $ref: '#/components/schemas/ChatCompletionResponse',
                  },
                  example: {
                    id: '550e8400-e29b-41d4-a716-446655440000',
                    object: 'chat.completion',
                    created: 1797326400,
                    model: PUBLIC_MODEL_ALIAS,
                    choices: [
                      {
                        index: 0,
                        message: {
                          role: 'assistant',
                          content:
                            'A database index is a lookup structure that speeds up row retrieval at the cost of extra storage and write overhead.',
                        },
                        finish_reason: 'stop',
                      },
                    ],
                    usage: {
                      prompt_tokens: 79,
                      completion_tokens: 152,
                      total_tokens: 231,
                    },
                    gateway: {
                      provider: 'groq',
                      upstream_model: 'openai/gpt-oss-20b',
                      fallback_used: false,
                      accounting_complete: true,
                    },
                  },
                },
              },
            },
            '400': errorResponseRef(
              'Malformed JSON, schema validation error, unknown field, or unsupported option (such as stream: true). Consumes zero budget.',
              'INVALID_REQUEST',
              'Invalid request payload.',
            ),
            '401': errorResponseRef(
              'Missing, malformed, unknown, or revoked virtual API key.',
              'INVALID_API_KEY',
              'Missing or invalid API key.',
            ),
            '413': errorResponseRef(
              'JSON request body exceeds the 64 KiB limit.',
              'PAYLOAD_TOO_LARGE',
              'Request payload exceeds maximum allowed size.',
            ),
            '429': errorResponseRef(
              'Virtual key lifetime request cap is exhausted. No upstream provider call is made.',
              'BUDGET_EXCEEDED',
              'Request allowance exhausted.',
            ),
            '502': errorResponseRef(
              'Non-retryable upstream 4xx configuration/compatibility error, malformed 2xx response, or upstream 5xx failure.',
              'UPSTREAM_FAILURE',
              'Upstream model provider failed to complete the request.',
            ),
            '503': errorResponseRef(
              'PostgreSQL unavailable at admission/persistence, or upstream 429/503 unavailable after fallback policy.',
              'SERVICE_UNAVAILABLE',
              'Database temporarily unavailable.',
            ),
            '504': errorResponseRef(
              'Upstream attempt timeout or overall request deadline exceeded.',
              'UPSTREAM_TIMEOUT',
              'Upstream model request timed out.',
            ),
            '500': errorResponseRef(
              'Unexpected internal error (sanitized; no internal details returned).',
              'INTERNAL_ERROR',
              'An unexpected internal error occurred.',
            ),
          },
        },
      },
      '/v1/usage': {
        get: {
          tags: ['Usage and Accounting'],
          summary: 'Get authenticated key usage and estimated spend',
          description:
            'Returns a consistent snapshot of the authenticated virtual key lifetime budget, logical request outcomes, provider attempts, token totals, and estimated USD spend. Remains readable even when the key budget is exhausted, but denies revoked keys with 401. Callers can only inspect their own key.',
          security: [{ VirtualApiKey: [] }],
          responses: {
            '200': {
              description: 'Key usage summary.',
              headers: {
                'X-Request-Id': {
                  $ref: '#/components/headers/XRequestId',
                },
              },
              content: {
                'application/json': {
                  schema: {
                    $ref: '#/components/schemas/UsageSummaryResponse',
                  },
                  example: {
                    key_id: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
                    budget_type: 'lifetime_requests',
                    limit: 5,
                    admitted: 1,
                    remaining: 4,
                    succeeded: 1,
                    failed: 0,
                    pending: 0,
                    provider_attempts: 1,
                    known_input_tokens: 79,
                    known_output_tokens: 152,
                    known_estimated_cost_usd: '0.0000681500',
                    unknown_cost_attempts: 0,
                    unknown_usage_attempts: 0,
                    accounting_complete: true,
                  },
                },
              },
            },
            '401': errorResponseRef(
              'Missing, malformed, unknown, or revoked virtual API key.',
              'INVALID_API_KEY',
              'Missing or invalid API key.',
            ),
            '503': errorResponseRef(
              'PostgreSQL temporarily unavailable while querying usage.',
              'SERVICE_UNAVAILABLE',
              'Database temporarily unavailable.',
            ),
            '500': errorResponseRef(
              'Unexpected internal error (sanitized).',
              'INTERNAL_ERROR',
              'An unexpected internal error occurred.',
            ),
          },
        },
      },
    },
  } as const;
}
