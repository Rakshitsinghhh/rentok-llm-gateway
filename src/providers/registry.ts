import type { AppEnv } from '../config/env.js';
import { DEFAULT_DEMO_MODEL, DEMO_PROVIDER_NAME, DemoProviderAdapter } from './demo.js';
import { OpenAICompatibleAdapter } from './openai.js';
import type { ProviderAdapter } from './types.js';

export interface ProviderRegistry {
  primary: ProviderAdapter;
  fallback: ProviderAdapter | null;
}

export function createProviderRegistry(env: AppEnv, fetchImpl?: typeof fetch): ProviderRegistry {
  if (
    env.NODE_ENV === 'production' &&
    (env.PRIMARY_PROVIDER === DEMO_PROVIDER_NAME ||
      (env.FALLBACK_ENABLED && env.FALLBACK_PROVIDER === DEMO_PROVIDER_NAME))
  ) {
    throw new Error('Demo provider cannot be enabled in production.');
  }

  const primary: ProviderAdapter =
    env.PRIMARY_PROVIDER === DEMO_PROVIDER_NAME
      ? new DemoProviderAdapter(env.PRIMARY_MODEL || DEFAULT_DEMO_MODEL)
      : new OpenAICompatibleAdapter({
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
