import { z } from 'zod';
import { type ChatInput, type ProviderAdapter, ProviderError, type ProviderResult } from './types.js';

const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024; // 1 MiB

const upstreamChoicesSchema = z.object({
  model: z.string().min(1).optional(),
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string().nullable().optional(),
        }),
        finish_reason: z.string().nullable().optional(),
      }),
    )
    .min(1),
});

function buildModelSpecificParams(providerName: string, model: string): Record<string, unknown> {
  if (providerName === 'groq' && model === 'openai/gpt-oss-20b') {
    // Keep reasoning concise so visible answer fits comfortably within max_tokens <= 512.
    return { reasoning_effort: 'low' };
  }
  return {};
}

function extractValidUsage(rawUsage: unknown): {
  inputTokens: number | null;
  outputTokens: number | null;
} {
  if (!rawUsage || typeof rawUsage !== 'object') {
    return { inputTokens: null, outputTokens: null };
  }
  const usageObj = rawUsage as Record<string, unknown>;
  const prompt = usageObj.prompt_tokens;
  const completion = usageObj.completion_tokens;

  const validPrompt =
    typeof prompt === 'number' && Number.isInteger(prompt) && prompt >= 0 ? prompt : null;
  const validCompletion =
    typeof completion === 'number' && Number.isInteger(completion) && completion >= 0
      ? completion
      : null;

  if (validPrompt === null || validCompletion === null) {
    return { inputTokens: null, outputTokens: null };
  }
  return { inputTokens: validPrompt, outputTokens: validCompletion };
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new ProviderError({
        kind: 'malformed',
        retryable: true,
        upstreamStatus: response.status,
        sanitizedCode: 'UPSTREAM_RESPONSE_TOO_LARGE',
        message: 'Upstream response exceeded byte limit.',
      });
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel();
          throw new ProviderError({
            kind: 'malformed',
            retryable: true,
            upstreamStatus: response.status,
            sanitizedCode: 'UPSTREAM_RESPONSE_TOO_LARGE',
            message: 'Upstream response exceeded byte limit.',
          });
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks).toString('utf8');
}

export function buildChatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  if (trimmed.endsWith('/chat/completions')) {
    return trimmed;
  }
  return `${trimmed}/chat/completions`;
}

export interface OpenAICompatibleAdapterConfig {
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  maxResponseBytes?: number;
  fetchImpl?: typeof fetch;
}

export class OpenAICompatibleAdapter implements ProviderAdapter {
  public readonly name: string;
  public readonly configuredModel: string;
  private readonly endpointUrl: string;
  private readonly apiKey: string;
  private readonly maxResponseBytes: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: OpenAICompatibleAdapterConfig) {
    this.name = config.name;
    this.configuredModel = config.model;
    this.endpointUrl = buildChatCompletionsUrl(config.baseUrl);
    this.apiKey = config.apiKey;
    this.maxResponseBytes = config.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async complete(input: ChatInput, signal: AbortSignal): Promise<ProviderResult> {
    let response: Response;
    try {
      response = await this.fetchImpl(this.endpointUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.configuredModel,
          messages: input.messages,
          max_tokens: input.maxTokens,
          temperature: input.temperature,
          stream: false,
          ...buildModelSpecificParams(this.name, this.configuredModel),
        }),
        redirect: 'error',
        signal,
      });
    } catch (err) {
      if (signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw new ProviderError({
          kind: 'timeout',
          retryable: true,
          upstreamStatus: null,
          sanitizedCode: 'UPSTREAM_TIMEOUT',
          message: 'Upstream provider request timed out.',
        });
      }
      throw new ProviderError({
        kind: 'transport',
        retryable: true,
        upstreamStatus: null,
        sanitizedCode: 'UPSTREAM_TRANSPORT_ERROR',
        message: 'Failed to reach upstream provider.',
      });
    }

    if (response.status === 429) {
      await response.body?.cancel().catch(() => undefined);
      throw new ProviderError({
        kind: 'rate_limit',
        retryable: true,
        upstreamStatus: 429,
        sanitizedCode: 'UPSTREAM_RATE_LIMIT',
        message: 'Upstream provider rate limit or quota reached.',
      });
    }

    if (response.status >= 500 && response.status <= 599) {
      await response.body?.cancel().catch(() => undefined);
      throw new ProviderError({
        kind: 'upstream_5xx',
        retryable: true,
        upstreamStatus: response.status,
        sanitizedCode: `UPSTREAM_HTTP_${response.status}`,
        message: 'Upstream provider returned a server error.',
      });
    }

    if (response.status < 200 || response.status >= 300) {
      await response.body?.cancel().catch(() => undefined);
      throw new ProviderError({
        kind: 'config_or_client',
        retryable: false,
        upstreamStatus: response.status,
        sanitizedCode: `UPSTREAM_HTTP_${response.status}`,
        message: 'Upstream provider rejected the configured request.',
      });
    }

    let rawText: string;
    try {
      rawText = await readBoundedText(response, this.maxResponseBytes);
    } catch (err) {
      if (err instanceof ProviderError) {
        throw err;
      }
      if (signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw new ProviderError({
          kind: 'timeout',
          retryable: true,
          upstreamStatus: response.status,
          sanitizedCode: 'UPSTREAM_TIMEOUT',
          message: 'Upstream provider response timed out.',
        });
      }
      throw new ProviderError({
        kind: 'transport',
        retryable: true,
        upstreamStatus: response.status,
        sanitizedCode: 'UPSTREAM_READ_ERROR',
        message: 'Failed while reading upstream provider response.',
      });
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      throw new ProviderError({
        kind: 'malformed',
        retryable: true,
        upstreamStatus: response.status,
        sanitizedCode: 'UPSTREAM_INVALID_JSON',
        message: 'Upstream provider returned invalid JSON.',
      });
    }

    // Validate usage and model identity independently so valid billing metrics are preserved
    // even when assistant content is empty, null, or truncated by token limits.
    const rawObj =
      parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson)
        ? (parsedJson as Record<string, unknown>)
        : null;
    const usage = extractValidUsage(rawObj?.usage);
    const returnedModel =
      typeof rawObj?.model === 'string' && rawObj.model.length > 0 ? rawObj.model : null;

    const validated = upstreamChoicesSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new ProviderError({
        kind: 'malformed',
        retryable: true,
        upstreamStatus: response.status,
        sanitizedCode: 'UPSTREAM_INVALID_SCHEMA',
        message: 'Upstream provider returned an unexpected response shape.',
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        returnedModel,
      });
    }

    const choice = validated.data.choices[0]!;
    const finishReason = choice.finish_reason ?? 'stop';
    const content = choice.message.content;

    if (typeof content !== 'string' || content.length === 0) {
      if (finishReason === 'length') {
        throw new ProviderError({
          kind: 'incomplete_output',
          retryable: true,
          upstreamStatus: response.status,
          sanitizedCode: 'UPSTREAM_EMPTY_COMPLETION_LENGTH',
          message: 'Upstream model exhausted completion tokens before producing visible content.',
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          returnedModel,
          finishReason,
        });
      }

      throw new ProviderError({
        kind: 'malformed',
        retryable: true,
        upstreamStatus: response.status,
        sanitizedCode: 'UPSTREAM_EMPTY_CONTENT',
        message: 'Upstream provider returned empty message content.',
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        returnedModel,
        finishReason,
      });
    }

    return {
      text: content,
      upstreamModel: this.configuredModel,
      returnedModel: validated.data.model ?? returnedModel,
      finishReason,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      upstreamStatus: response.status,
    };
  }
}
