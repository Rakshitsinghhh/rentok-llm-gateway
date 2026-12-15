import type { Logger } from 'pino';
import { findModelPricing, type ModelPriceMap, PUBLIC_MODEL_ALIAS } from '../config/models.js';
import { GatewayHttpError, type GatewayErrorCode } from '../lib/errors.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { type ChatInput, type ProviderAdapter, ProviderError, type ProviderResult } from '../providers/types.js';
import type { GatewayRepository } from '../repositories/gateway-repository.js';
import type { ChatCompletionRequest, ChatCompletionResponse } from '../schemas/chat.js';
import { type AttemptAccounting, calculateAttemptAccounting } from './pricing.js';

export interface GatewayServiceConfig {
  providerTimeoutMs: number;
  requestDeadlineMs: number;
  pricingMap: ModelPriceMap;
}

function mapProviderErrorToGateway(err: ProviderError): {
  status: number;
  code: GatewayErrorCode;
  message: string;
} {
  switch (err.kind) {
    case 'timeout':
      return {
        status: 504,
        code: 'UPSTREAM_TIMEOUT',
        message: 'Upstream model request timed out.',
      };
    case 'rate_limit':
      return {
        status: 503,
        code: 'SERVICE_UNAVAILABLE',
        message: 'Upstream model provider is temporarily unavailable.',
      };
    case 'upstream_5xx':
      if (err.upstreamStatus === 503) {
        return {
          status: 503,
          code: 'SERVICE_UNAVAILABLE',
          message: 'Upstream model provider is temporarily unavailable.',
        };
      }
      return {
        status: 502,
        code: 'UPSTREAM_FAILURE',
        message: 'Upstream model provider failed to complete the request.',
      };
    case 'incomplete_output':
      return {
        status: 502,
        code: 'UPSTREAM_FAILURE',
        message: 'Upstream model exhausted its token allowance before producing visible content.',
      };
    case 'config_or_client':
    case 'malformed':
    case 'transport':
      return {
        status: 502,
        code: 'UPSTREAM_FAILURE',
        message: 'Upstream model provider failed to complete the request.',
      };
  }
}

function normalizeProviderError(err: unknown, signal: AbortSignal): ProviderError {
  if (err instanceof ProviderError) {
    return err;
  }
  if (signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
    return new ProviderError({
      kind: 'timeout',
      retryable: true,
      upstreamStatus: null,
      sanitizedCode: 'UPSTREAM_TIMEOUT',
      message: 'Upstream provider request timed out.',
    });
  }
  return new ProviderError({
    kind: 'transport',
    retryable: true,
    upstreamStatus: null,
    sanitizedCode: 'UPSTREAM_TRANSPORT_ERROR',
    message: 'Upstream provider request failed.',
  });
}

function createAttemptSignal(timeoutMs: number): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => clearTimeout(timer),
  };
}

export class GatewayService {
  private readonly dbWriteReserveMs: number;

  constructor(
    private readonly repo: GatewayRepository,
    private readonly registry: ProviderRegistry,
    private readonly config: GatewayServiceConfig,
    private readonly logger: Logger,
  ) {
    // Reserve bounded headroom for final DB writes within the overall request deadline.
    this.dbWriteReserveMs = Math.min(1000, Math.max(50, Math.floor(config.requestDeadlineMs * 0.1)));
  }

  private computeAccountingForOutcome(
    adapter: ProviderAdapter,
    returnedModel: string | null,
    inputTokens: number | null,
    outputTokens: number | null,
  ): { recordedUpstreamModel: string; accounting: AttemptAccounting } {
    const configuredPricing = findModelPricing(
      this.config.pricingMap,
      adapter.name,
      adapter.configuredModel,
    );
    let effectivePricing = configuredPricing;
    let recordedUpstreamModel = adapter.configuredModel;

    if (returnedModel && returnedModel !== adapter.configuredModel) {
      const returnedPricing = findModelPricing(
        this.config.pricingMap,
        adapter.name,
        returnedModel,
      );
      if (returnedPricing) {
        effectivePricing = returnedPricing;
        recordedUpstreamModel = returnedModel;
      } else {
        // Returned model identity differs and has no verified price entry; flag cost unknown.
        effectivePricing = null;
      }
    }

    const accounting = calculateAttemptAccounting({
      inputTokens,
      outputTokens,
      pricing: effectivePricing,
    });

    return { recordedUpstreamModel, accounting };
  }

  async completeChat(params: {
    requestId: string;
    keyId: string;
    payload: ChatCompletionRequest;
  }): Promise<ChatCompletionResponse> {
    const { requestId, keyId, payload } = params;
    const deadlineAtMs = performance.now() + this.config.requestDeadlineMs;

    let admission;
    try {
      admission = await this.repo.admitRequest(keyId, requestId, payload.model);
    } catch {
      this.logger.error({ requestId, keyId, stage: 'admission' }, 'Database unavailable during admission');
      throw new GatewayHttpError(503, 'SERVICE_UNAVAILABLE', 'Database temporarily unavailable.');
    }

    if (!admission.admitted) {
      if (admission.reason === 'inactive_or_missing') {
        throw new GatewayHttpError(401, 'INVALID_API_KEY', 'Missing or invalid API key.');
      }
      throw new GatewayHttpError(429, 'BUDGET_EXCEEDED', 'Request allowance exhausted.');
    }

    const chatInput: ChatInput = {
      messages: payload.messages,
      maxTokens: payload.max_tokens,
      temperature: payload.temperature,
    };

    const primary = this.registry.primary;
    const attempt1Result = await this.runSingleAttempt({
      requestId,
      keyId,
      attemptNo: 1,
      adapter: primary,
      input: chatInput,
      deadlineAtMs,
      priorAttemptIncomplete: false,
    });

    if (attempt1Result.ok) {
      return attempt1Result.response;
    }

    const primaryErr = attempt1Result.error;
    const { accounting: primaryAccounting } = this.computeAccountingForOutcome(
      primary,
      primaryErr.returnedModel,
      primaryErr.inputTokens,
      primaryErr.outputTokens,
    );

    const fallback = this.registry.fallback;
    const remainingForFallbackMs = Math.floor(deadlineAtMs - performance.now() - this.dbWriteReserveMs);
    const canFallback =
      fallback !== null && primaryErr.retryable && remainingForFallbackMs > 100;

    if (!canFallback) {
      const mapped = mapProviderErrorToGateway(primaryErr);
      await this.finalizeTerminalFailure({
        requestId,
        keyId,
        attemptId: attempt1Result.attemptId,
        attemptNo: 1,
        err: primaryErr,
        accounting: primaryAccounting,
        latencyMs: attempt1Result.latencyMs,
        gatewayErrorCode: mapped.code,
      });
      throw new GatewayHttpError(mapped.status, mapped.code, mapped.message);
    }

    // Persist primary attempt failure (including any reported usage/cost) before invoking fallback.
    try {
      await this.repo.finishAttemptOnly({
        attemptId: attempt1Result.attemptId,
        status: 'failed',
        upstreamStatus: primaryErr.upstreamStatus,
        errorCode: primaryErr.sanitizedCode,
        inputTokens: primaryAccounting.inputTokens,
        outputTokens: primaryAccounting.outputTokens,
        estimatedCostUsd: primaryAccounting.estimatedCostUsd,
        usageSource: primaryAccounting.usageSource,
        latencyMs: attempt1Result.latencyMs,
      });
    } catch {
      this.logger.error(
        { requestId, keyId, attemptNo: 1, stage: 'persist_primary_failure' },
        'Database unavailable while recording failed primary attempt',
      );
      throw new GatewayHttpError(503, 'SERVICE_UNAVAILABLE', 'Database temporarily unavailable.');
    }

    const primaryHadIncompleteAccounting =
      primaryAccounting.inputTokens === null ||
      primaryAccounting.outputTokens === null ||
      primaryAccounting.estimatedCostUsd === null;

    const attempt2Result = await this.runSingleAttempt({
      requestId,
      keyId,
      attemptNo: 2,
      adapter: fallback,
      input: chatInput,
      deadlineAtMs,
      priorAttemptIncomplete: primaryHadIncompleteAccounting,
    });

    if (attempt2Result.ok) {
      return attempt2Result.response;
    }

    const fallbackErr = attempt2Result.error;
    const mapped2 = mapProviderErrorToGateway(fallbackErr);

    if (attempt2Result.attemptStarted) {
      const { accounting: fallbackAccounting } = this.computeAccountingForOutcome(
        fallback,
        fallbackErr.returnedModel,
        fallbackErr.inputTokens,
        fallbackErr.outputTokens,
      );
      await this.finalizeTerminalFailure({
        requestId,
        keyId,
        attemptId: attempt2Result.attemptId,
        attemptNo: 2,
        err: fallbackErr,
        accounting: fallbackAccounting,
        latencyMs: attempt2Result.latencyMs,
        gatewayErrorCode: mapped2.code,
      });
    } else {
      try {
        await this.repo.finalizeRequestWithoutAttempt(requestId, mapped2.code, 1);
      } catch {
        this.logger.error(
          { requestId, keyId, stage: 'finalize_without_attempt_2' },
          'Database unavailable while finalizing timed-out request',
        );
        throw new GatewayHttpError(503, 'SERVICE_UNAVAILABLE', 'Database temporarily unavailable.');
      }
    }

    throw new GatewayHttpError(mapped2.status, mapped2.code, mapped2.message);
  }

  private async runSingleAttempt(params: {
    requestId: string;
    keyId: string;
    attemptNo: 1 | 2;
    adapter: ProviderAdapter;
    input: ChatInput;
    deadlineAtMs: number;
    priorAttemptIncomplete: boolean;
  }): Promise<
    | { ok: true; response: ChatCompletionResponse }
    | {
        ok: false;
        attemptStarted: boolean;
        attemptId: string;
        error: ProviderError;
        latencyMs: number;
      }
  > {
    const {
      requestId,
      keyId,
      attemptNo,
      adapter,
      input,
      deadlineAtMs,
      priorAttemptIncomplete,
    } = params;

    const remainingBudgetMs = Math.floor(deadlineAtMs - performance.now() - this.dbWriteReserveMs);
    if (remainingBudgetMs <= 0) {
      return {
        ok: false,
        attemptStarted: false,
        attemptId: '',
        latencyMs: 0,
        error: new ProviderError({
          kind: 'timeout',
          retryable: false,
          upstreamStatus: null,
          sanitizedCode: 'REQUEST_DEADLINE_EXCEEDED',
          message: 'Overall request deadline exceeded before provider attempt.',
        }),
      };
    }

    const configuredPricing = findModelPricing(
      this.config.pricingMap,
      adapter.name,
      adapter.configuredModel,
    );
    const configuredRates = calculateAttemptAccounting({
      inputTokens: null,
      outputTokens: null,
      pricing: configuredPricing,
    });

    let attemptId: string;
    try {
      attemptId = await this.repo.startAttempt({
        requestId,
        attemptNo,
        provider: adapter.name,
        upstreamModel: adapter.configuredModel,
        inputRate: configuredRates.inputRate,
        outputRate: configuredRates.outputRate,
        pricingRef: configuredRates.pricingRef,
      });
    } catch {
      this.logger.error(
        { requestId, keyId, attemptNo, provider: adapter.name, stage: 'start_attempt' },
        'Database unavailable before provider call',
      );
      if (attemptNo === 1) {
        await this.repo
          .finalizeRequestWithoutAttempt(requestId, 'SERVICE_UNAVAILABLE', null)
          .catch(() => undefined);
      }
      throw new GatewayHttpError(503, 'SERVICE_UNAVAILABLE', 'Database temporarily unavailable.');
    }

    const timeoutMs = Math.min(this.config.providerTimeoutMs, remainingBudgetMs);
    const { signal, cleanup } = createAttemptSignal(timeoutMs);
    const startedMs = performance.now();

    let result: ProviderResult;
    try {
      result = await adapter.complete(input, signal);
    } catch (rawErr) {
      cleanup();
      const latencyMs = Math.max(0, Math.round(performance.now() - startedMs));
      const err = normalizeProviderError(rawErr, signal);
      this.logger.warn(
        {
          requestId,
          keyId,
          attemptNo,
          provider: adapter.name,
          status: 'failed',
          upstreamStatus: err.upstreamStatus,
          errorCode: err.sanitizedCode,
          latencyMs,
        },
        'Provider attempt failed',
      );
      return {
        ok: false,
        attemptStarted: true,
        attemptId,
        error: err,
        latencyMs,
      };
    }
    cleanup();

    const latencyMs = Math.max(0, Math.round(performance.now() - startedMs));

    const { recordedUpstreamModel, accounting } = this.computeAccountingForOutcome(
      adapter,
      result.returnedModel,
      result.inputTokens,
      result.outputTokens,
    );

    try {
      await this.repo.finalizeRequestWithAttempt({
        requestId,
        requestStatus: 'succeeded',
        finalAttemptNo: attemptNo,
        requestErrorCode: null,
        attempt: {
          attemptId,
          status: 'succeeded',
          upstreamStatus: result.upstreamStatus,
          errorCode: null,
          inputTokens: accounting.inputTokens,
          outputTokens: accounting.outputTokens,
          estimatedCostUsd: accounting.estimatedCostUsd,
          usageSource: accounting.usageSource,
          latencyMs,
        },
      });
    } catch {
      // Never retry or call fallback after a provider call succeeded and DB persistence failed.
      this.logger.error(
        {
          requestId,
          keyId,
          attemptNo,
          provider: adapter.name,
          stage: 'finalize_success',
        },
        'Database unavailable after provider response',
      );
      throw new GatewayHttpError(503, 'SERVICE_UNAVAILABLE', 'Database temporarily unavailable.');
    }

    this.logger.info(
      {
        requestId,
        keyId,
        attemptNo,
        provider: adapter.name,
        status: 'succeeded',
        latencyMs,
      },
      'Chat completion succeeded',
    );

    const hasKnownUsage = accounting.inputTokens !== null && accounting.outputTokens !== null;
    const accountingComplete =
      !priorAttemptIncomplete && hasKnownUsage && accounting.estimatedCostUsd !== null;

    const response: ChatCompletionResponse = {
      id: requestId,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: PUBLIC_MODEL_ALIAS,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: result.text,
          },
          finish_reason: result.finishReason,
        },
      ],
      usage: hasKnownUsage
        ? {
            prompt_tokens: accounting.inputTokens!,
            completion_tokens: accounting.outputTokens!,
            total_tokens: accounting.inputTokens! + accounting.outputTokens!,
          }
        : null,
      gateway: {
        provider: adapter.name,
        upstream_model: recordedUpstreamModel,
        fallback_used: attemptNo === 2,
        accounting_complete: accountingComplete,
      },
    };

    return { ok: true, response };
  }

  private async finalizeTerminalFailure(params: {
    requestId: string;
    keyId: string;
    attemptId: string;
    attemptNo: 1 | 2;
    err: ProviderError;
    accounting: AttemptAccounting;
    latencyMs: number;
    gatewayErrorCode: GatewayErrorCode;
  }): Promise<void> {
    try {
      await this.repo.finalizeRequestWithAttempt({
        requestId: params.requestId,
        requestStatus: 'failed',
        finalAttemptNo: params.attemptNo,
        requestErrorCode: params.gatewayErrorCode,
        attempt: {
          attemptId: params.attemptId,
          status: 'failed',
          upstreamStatus: params.err.upstreamStatus,
          errorCode: params.err.sanitizedCode,
          inputTokens: params.accounting.inputTokens,
          outputTokens: params.accounting.outputTokens,
          estimatedCostUsd: params.accounting.estimatedCostUsd,
          usageSource: params.accounting.usageSource,
          latencyMs: params.latencyMs,
        },
      });
    } catch {
      this.logger.error(
        {
          requestId: params.requestId,
          keyId: params.keyId,
          attemptNo: params.attemptNo,
          stage: 'finalize_failure',
        },
        'Database unavailable while persisting terminal failure',
      );
      throw new GatewayHttpError(503, 'SERVICE_UNAVAILABLE', 'Database temporarily unavailable.');
    }
  }
}
