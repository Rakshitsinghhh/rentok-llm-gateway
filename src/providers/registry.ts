import type { AppEnv } from '../config/env.js';
import { OpenAICompatibleAdapter } from './openai.js';
import type { ProviderAdapter } from './types.js';

export interface ProviderRegistry {
  primary: ProviderAdapter;
  fallback: ProviderAdapter | null;
}

export function createProviderRegistry(env: AppEnv, fetchImpl?: typeof fetch): ProviderRegistry {
  const primary = new OpenAICompatibleAdapter({
    name: env.PRIMARY_PROVIDER,
    baseUrl: env.PRIMARY_BASE_URL,
    apiKey: env.PRIMARY_API_KEY,
    model: env.PRIMARY_MODEL,
    ...(fetchImpl ? { fetchImpl } : {}),
  });

  const fallback = env.FALLBACK_ENABLED
    ? new OpenAICompatibleAdapter({
        name: env.FALLBACK_PROVIDER,
        baseUrl: env.FALLBACK_BASE_URL,
        apiKey: env.FALLBACK_API_KEY,
        model: env.FALLBACK_MODEL,
        ...(fetchImpl ? { fetchImpl } : {}),
      })
    : null;

  return { primary, fallback };
}
