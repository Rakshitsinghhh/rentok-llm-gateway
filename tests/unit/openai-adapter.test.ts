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

  it('sends reasoning_effort=low only for groq openai/gpt-oss-20b and ignores internal reasoning on 200', async () => {
    let groqBody: Record<string, unknown> = {};
    const groqAdapter = new OpenAICompatibleAdapter({
      name: 'groq',
      baseUrl: 'https://api.groq.com/openai/v1',
      apiKey: 'secret',
      model: 'openai/gpt-oss-20b',
      fetchImpl: async (_url, init) => {
        groqBody = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify({
            model: 'openai/gpt-oss-20b',
            choices: [
              {
                message: {
                  content: 'Final visible answer.',
                  reasoning: 'SECRET_INTERNAL_REASONING_TEXT',
                },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 42, completion_tokens: 18 },
          }),
          { status: 200 },
        );
      },
    });

    const groqRes = await groqAdapter.complete(sampleInput, new AbortController().signal);
    expect(groqBody.reasoning_effort).toBe('low');
    expect(groqRes.text).toBe('Final visible answer.');
    expect(groqRes.text).not.toContain('SECRET_INTERNAL_REASONING_TEXT');
    expect(groqRes.inputTokens).toBe(42);
    expect(groqRes.outputTokens).toBe(18);

    let otherBody: Record<string, unknown> = {};
    const nvidiaAdapter = makeAdapter(async (_url, init) => {
      otherBody = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Hello' }, finish_reason: 'stop' }],
        }),
        { status: 200 },
      );
    });
    await nvidiaAdapter.complete(sampleInput, new AbortController().signal);
    expect(otherBody).not.toHaveProperty('reasoning_effort');
  });

  it('handles empty content with finish_reason=length while preserving valid usage and hiding reasoning', async () => {
    const adapter = makeAdapter(
      async () =>
        new Response(
          JSON.stringify({
            model: 'openai/gpt-oss-20b',
            choices: [
              {
                message: {
                  content: '',
                  reasoning: 'PRIVATE_REASONING_TRACE_SHOULD_NOT_LEAK',
                },
                finish_reason: 'length',
              },
            ],
            usage: {
              prompt_tokens: 82,
              completion_tokens: 512,
              total_tokens: 594,
              completion_tokens_details: { reasoning_tokens: 510 },
            },
          }),
          { status: 200 },
        ),
    );

    let caught: unknown;
    try {
      await adapter.complete(sampleInput, new AbortController().signal);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ProviderError);
    const providerErr = caught as ProviderError;
    expect(providerErr.kind).toBe('incomplete_output');
    expect(providerErr.retryable).toBe(true);
    expect(providerErr.sanitizedCode).toBe('UPSTREAM_EMPTY_COMPLETION_LENGTH');
    expect(providerErr.finishReason).toBe('length');
    expect(providerErr.inputTokens).toBe(82);
    expect(providerErr.outputTokens).toBe(512);
    expect(providerErr.returnedModel).toBe('openai/gpt-oss-20b');
    expect(providerErr.message).not.toContain('PRIVATE_REASONING_TRACE');
  });

  it('preserves valid usage on null content and malformed choices shape', async () => {
    const nullContentAdapter = makeAdapter(
      async () =>
        new Response(
          JSON.stringify({
            model: 'test-model',
            choices: [{ message: { content: null }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 15, completion_tokens: 0 },
          }),
          { status: 200 },
        ),
    );

    await expect(
      nullContentAdapter.complete(sampleInput, new AbortController().signal),
    ).rejects.toMatchObject({
      kind: 'malformed',
      sanitizedCode: 'UPSTREAM_EMPTY_CONTENT',
      inputTokens: 15,
      outputTokens: 0,
    } satisfies Partial<ProviderError>);

    const badChoicesAdapter = makeAdapter(
      async () =>
        new Response(
          JSON.stringify({
            model: 'test-model',
            choices: [],
            usage: { prompt_tokens: 21, completion_tokens: 9 },
          }),
          { status: 200 },
        ),
    );

    await expect(
      badChoicesAdapter.complete(sampleInput, new AbortController().signal),
    ).rejects.toMatchObject({
      kind: 'malformed',
      sanitizedCode: 'UPSTREAM_INVALID_SCHEMA',
      inputTokens: 21,
      outputTokens: 9,
    } satisfies Partial<ProviderError>);
  });
});
