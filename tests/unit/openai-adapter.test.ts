import { describe, expect, it } from 'vitest';
import { OpenAICompatibleAdapter } from '../../src/providers/openai.js';
import { ProviderError } from '../../src/providers/types.js';

const sampleInput = {
  messages: [{ role: 'user' as const, content: 'Hello' }],
  maxTokens: 32,
  temperature: 0.2,
};

function makeAdapter(fetchImpl: typeof fetch, maxResponseBytes?: number): OpenAICompatibleAdapter {
  return new OpenAICompatibleAdapter({
    name: 'nvidia',
    baseUrl: 'https://provider.example/v1',
    apiKey: 'secret-provider-key',
    model: 'meta/llama-3.1-8b-instruct',
    fetchImpl,
    ...(maxResponseBytes ? { maxResponseBytes } : {}),
  });
}

describe('OpenAICompatibleAdapter', () => {
  it('sends server-side key and stream=false with redirect=error', async () => {
    let capturedInit: RequestInit | undefined;
    let capturedUrl = '';

    const adapter = makeAdapter(async (url, init) => {
      capturedUrl = String(url);
      capturedInit = init;
      return new Response(
        JSON.stringify({
          model: 'meta/llama-3.1-8b-instruct',
          choices: [{ message: { content: 'Hi there.' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 3 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const result = await adapter.complete(sampleInput, new AbortController().signal);
    expect(capturedUrl).toBe('https://provider.example/v1/chat/completions');
    expect(capturedInit?.redirect).toBe('error');
    expect((capturedInit?.headers as Record<string, string>).Authorization).toBe(
      'Bearer secret-provider-key',
    );
    expect(JSON.parse(String(capturedInit?.body))).toMatchObject({
      model: 'meta/llama-3.1-8b-instruct',
      stream: false,
    });
    expect(result.text).toBe('Hi there.');
    expect(result.inputTokens).toBe(10);
    expect(result.outputTokens).toBe(3);
  });

  it('returns text with null usage when usage is missing on 200', async () => {
    const adapter = makeAdapter(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'Valid text' }, finish_reason: 'stop' }],
          }),
          { status: 200 },
        ),
    );

    const result = await adapter.complete(sampleInput, new AbortController().signal);
    expect(result.text).toBe('Valid text');
    expect(result.inputTokens).toBeNull();
    expect(result.outputTokens).toBeNull();
  });

  it('classifies 429 and 5xx as retryable, and 401 as nonretryable config_or_client', async () => {
    const rateLimited = makeAdapter(async () => new Response('rate limited', { status: 429 }));
    await expect(rateLimited.complete(sampleInput, new AbortController().signal)).rejects.toMatchObject(
      {
        kind: 'rate_limit',
        retryable: true,
        upstreamStatus: 429,
      } satisfies Partial<ProviderError>,
    );

    const serverErr = makeAdapter(async () => new Response('bad gateway', { status: 502 }));
    await expect(serverErr.complete(sampleInput, new AbortController().signal)).rejects.toMatchObject(
      {
        kind: 'upstream_5xx',
        retryable: true,
        upstreamStatus: 502,
      } satisfies Partial<ProviderError>,
    );

    const authErr = makeAdapter(
      async () => new Response('invalid secret-provider-key', { status: 401 }),
    );
    await expect(authErr.complete(sampleInput, new AbortController().signal)).rejects.toMatchObject({
      kind: 'config_or_client',
      retryable: false,
      upstreamStatus: 401,
    } satisfies Partial<ProviderError>);
  });

  it('rejects oversized 200 responses as retryable malformed error', async () => {
    const adapter = makeAdapter(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'x'.repeat(200) }, finish_reason: 'stop' }],
          }),
          { status: 200 },
        ),
      50,
    );

    await expect(adapter.complete(sampleInput, new AbortController().signal)).rejects.toMatchObject({
      kind: 'malformed',
      retryable: true,
    } satisfies Partial<ProviderError>);
  });
});
