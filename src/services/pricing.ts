import { Decimal } from 'decimal.js';
import type { ModelPriceEntry } from '../config/models.js';
import type { UsageSource } from '../entities/provider-attempt.js';

export interface AttemptAccounting {
  inputTokens: number | null;
  outputTokens: number | null;
  inputRate: string | null;
  outputRate: string | null;
  estimatedCostUsd: string | null;
  usageSource: UsageSource;
  pricingRef: string | null;
}

export function calculateAttemptAccounting(params: {
  inputTokens: number | null;
  outputTokens: number | null;
  pricing: ModelPriceEntry | null;
}): AttemptAccounting {
  const { inputTokens, outputTokens, pricing } = params;
  const hasKnownUsage =
    inputTokens !== null &&
    outputTokens !== null &&
    Number.isInteger(inputTokens) &&
    Number.isInteger(outputTokens) &&
    inputTokens >= 0 &&
    outputTokens >= 0;

  const usageSource: UsageSource = hasKnownUsage ? 'reported' : 'unknown';
  const inputRate = pricing ? new Decimal(pricing.inputUsdPerMillion).toFixed(10) : null;
  const outputRate = pricing ? new Decimal(pricing.outputUsdPerMillion).toFixed(10) : null;
  const pricingRef = pricing ? pricing.pricingRef : null;

  if (!hasKnownUsage || !pricing) {
    return {
      inputTokens: hasKnownUsage ? inputTokens : null,
      outputTokens: hasKnownUsage ? outputTokens : null,
      inputRate,
      outputRate,
      estimatedCostUsd: null,
      usageSource,
      pricingRef,
    };
  }

  const inputCost = new Decimal(inputTokens).mul(pricing.inputUsdPerMillion);
  const outputCost = new Decimal(outputTokens).mul(pricing.outputUsdPerMillion);
  const totalUsd = inputCost.plus(outputCost).div(1_000_000);

  return {
    inputTokens,
    outputTokens,
    inputRate,
    outputRate,
    estimatedCostUsd: totalUsd.toFixed(10),
    usageSource,
    pricingRef,
  };
}
