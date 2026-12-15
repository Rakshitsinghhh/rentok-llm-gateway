import { describe, expect, it } from 'vitest';
import type { ModelPriceEntry } from '../../src/config/models.js';
import { calculateAttemptAccounting } from '../../src/services/pricing.js';

const samplePricing: ModelPriceEntry = {
  provider: 'test-provider',
  modelId: 'test-model',
  inputUsdPerMillion: '0.20',
  outputUsdPerMillion: '0.80',
  currency: 'USD',
  effectiveDate: '2026-12-14',
  sourceUrl: 'https://example.com/pricing',
  pricingRef: 'test-fixture-v1',
};

describe('decimal cost calculation', () => {
  it('computes exact USD decimal string for known token counts and rates', () => {
    const result = calculateAttemptAccounting({
      inputTokens: 1000,
      outputTokens: 500,
      pricing: samplePricing,
    });

    expect(result.estimatedCostUsd).toBe('0.0006000000');
    expect(result.inputRate).toBe('0.2000000000');
    expect(result.outputRate).toBe('0.8000000000');
    expect(result.usageSource).toBe('reported');
    expect(result.pricingRef).toBe('test-fixture-v1');
  });

  it('keeps missing usage as null rather than zero', () => {
    const result = calculateAttemptAccounting({
      inputTokens: null,
      outputTokens: null,
      pricing: samplePricing,
    });

    expect(result.inputTokens).toBeNull();
    expect(result.outputTokens).toBeNull();
    expect(result.estimatedCostUsd).toBeNull();
    expect(result.usageSource).toBe('unknown');
    expect(result.inputRate).toBe('0.2000000000');
  });

  it('records reported tokens with null cost when pricing is unknown', () => {
    const result = calculateAttemptAccounting({
      inputTokens: 120,
      outputTokens: 40,
      pricing: null,
    });

    expect(result.inputTokens).toBe(120);
    expect(result.outputTokens).toBe(40);
    expect(result.estimatedCostUsd).toBeNull();
    expect(result.usageSource).toBe('reported');
    expect(result.pricingRef).toBeNull();
  });

  it('matches verified Groq openai/gpt-oss-20b live example (79 input, 152 output -> 0.0000681500)', () => {
    const groqPricing: ModelPriceEntry = {
      provider: 'groq',
      modelId: 'openai/gpt-oss-20b',
      inputUsdPerMillion: '0.17',
      outputUsdPerMillion: '0.36',
      currency: 'USD',
      effectiveDate: '2026-12-15',
      sourceUrl: 'https://console.groq.com/docs/model/openai/gpt-oss-20b',
      pricingRef: 'groq-gpt-oss-20b-2026-12-15',
    };

    const result = calculateAttemptAccounting({
      inputTokens: 79,
      outputTokens: 152,
      pricing: groqPricing,
    });

    expect(result.estimatedCostUsd).toBe('0.0000681500');
  });
});
