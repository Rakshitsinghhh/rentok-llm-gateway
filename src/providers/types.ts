import type { ChatMessage } from '../schemas/chat.js';

export interface ChatInput {
  messages: ChatMessage[];
  maxTokens: number;
  temperature: number;
}

export interface ProviderResult {
  text: string;
  upstreamModel: string;
  returnedModel: string | null;
  finishReason: string;
  inputTokens: number | null;
  outputTokens: number | null;
  upstreamStatus: number;
}

export type ProviderErrorKind =
  | 'timeout'
  | 'transport'
  | 'rate_limit'
  | 'upstream_5xx'
  | 'malformed'
  | 'incomplete_output'
  | 'config_or_client';

export class ProviderError extends Error {
  public readonly kind: ProviderErrorKind;
  public readonly retryable: boolean;
  public readonly upstreamStatus: number | null;
  public readonly sanitizedCode: string;
  public readonly inputTokens: number | null;
  public readonly outputTokens: number | null;
  public readonly returnedModel: string | null;
  public readonly finishReason: string | null;

  constructor(params: {
    kind: ProviderErrorKind;
    retryable: boolean;
    upstreamStatus: number | null;
    sanitizedCode: string;
    message: string;
    inputTokens?: number | null;
    outputTokens?: number | null;
    returnedModel?: string | null;
    finishReason?: string | null;
  }) {
    super(params.message);
    this.name = 'ProviderError';
    this.kind = params.kind;
    this.retryable = params.retryable;
    this.upstreamStatus = params.upstreamStatus;
    this.sanitizedCode = params.sanitizedCode;
    this.inputTokens = params.inputTokens ?? null;
    this.outputTokens = params.outputTokens ?? null;
    this.returnedModel = params.returnedModel ?? null;
    this.finishReason = params.finishReason ?? null;
  }
}

export interface ProviderAdapter {
  readonly name: string;
  readonly configuredModel: string;
  complete(input: ChatInput, signal: AbortSignal): Promise<ProviderResult>;
}
