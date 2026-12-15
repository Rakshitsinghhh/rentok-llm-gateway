import { z } from 'zod';

export const PUBLIC_MODEL_ALIAS = 'gateway-chat' as const;

const decimalRateString = z
  .string()
  .regex(/^\d+(\.\d+)?$/, 'Rate must be a non-negative decimal string');

export const modelPriceEntrySchema = z.object({
  provider: z.string().min(1),
  modelId: z.string().min(1),
  inputUsdPerMillion: decimalRateString,
  outputUsdPerMillion: decimalRateString,
  currency: z.literal('USD'),
  effectiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  sourceUrl: z.string().url(),
  pricingRef: z.string().min(1),
});

export type ModelPriceEntry = z.infer<typeof modelPriceEntrySchema>;

export const modelPriceMapSchema = z.record(z.string(), modelPriceEntrySchema);

export type ModelPriceMap = z.infer<typeof modelPriceMapSchema>;

/**
 * Validated pricing table keyed by `${provider}:${modelId}`.
 * Unverified models are intentionally omitted so missing prices stay null
 * rather than being guessed or silently recorded as zero.
 */
export const DEFAULT_MODEL_PRICING: ModelPriceMap =
  modelPriceMapSchema.parse({
    'groq:openai/gpt-oss-20b': {
      provider: 'groq',
      modelId: 'openai/gpt-oss-20b',
      inputUsdPerMillion: '0.17',
      outputUsdPerMillion: '0.36',
      currency: 'USD',
      effectiveDate: '2026-12-15',
      sourceUrl: 'https://console.groq.com/docs/model/openai/gpt-oss-20b',
      pricingRef: 'groq-gpt-oss-20b-2026-12-15',
    },
    'demo:demo-local-v1': {
      provider: 'demo',
      modelId: 'demo-local-v1',
      inputUsdPerMillion: '0',
      outputUsdPerMillion: '0',
      currency: 'USD',
      effectiveDate: '2026-12-15',
      sourceUrl: 'https://localhost/demo-mode-simulated',
      pricingRef: 'local-demo-simulated-zero-usd',
    },
  });

export function getPricingKey(provider: string, modelId: string): string {
  return `${provider}:${modelId}`;
}

export function findModelPricing(
  pricingMap: ModelPriceMap,
  provider: string,
  modelId: string,
): ModelPriceEntry | null {
  const key = getPricingKey(provider, modelId);
  return pricingMap[key] ?? null;
}
