import { type ChatInput, type ProviderAdapter, ProviderError, type ProviderResult } from './types.js';

export const DEMO_PROVIDER_NAME = 'demo' as const;
export const DEFAULT_DEMO_MODEL = 'demo-local-v1' as const;

/**
 * Deterministic, credential-free local demo adapter.
 * Performs no external network I/O and emits clearly labeled simulated responses
 * so reviewers can exercise real PostgreSQL auth, budgets, and persistence locally.
 */
export class DemoProviderAdapter implements ProviderAdapter {
  public readonly name = DEMO_PROVIDER_NAME;
  public readonly configuredModel: string;

  constructor(model: string = DEFAULT_DEMO_MODEL) {
    this.configuredModel = model || DEFAULT_DEMO_MODEL;
  }

  async complete(input: ChatInput, signal: AbortSignal): Promise<ProviderResult> {
    if (signal.aborted) {
      throw new ProviderError({
        kind: 'timeout',
        retryable: true,
        upstreamStatus: null,
        sanitizedCode: 'UPSTREAM_TIMEOUT',
        message: 'Simulated demo request aborted by deadline.',
      });
    }

    const totalInputChars = input.messages.reduce((sum, msg) => sum + msg.content.length, 0);
    const lastUserMessage = [...input.messages]
      .reverse()
      .find((m) => m.role === 'user')?.content;
    const promptPreview = (lastUserMessage ?? input.messages[input.messages.length - 1]?.content ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);

    const simulatedText =
      `[DEMO MODE - SIMULATED RESPONSE] Deterministic local gateway reply for ` +
      `"${promptPreview}" (no external LLM API was called; synthetic token counts).`;

    const inputTokens = Math.max(8, Math.ceil(totalInputChars / 4));
    const outputTokens = Math.min(
      input.maxTokens,
      Math.max(12, Math.ceil(simulatedText.length / 4)),
    );

    return {
      text: simulatedText,
      upstreamModel: this.configuredModel,
      returnedModel: this.configuredModel,
      finishReason: 'stop',
      inputTokens,
      outputTokens,
      upstreamStatus: 200,
    };
  }
}
