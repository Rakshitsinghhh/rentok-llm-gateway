import { describe, expect, it } from 'vitest';
import { chatCompletionRequestSchema } from '../../src/schemas/chat.js';

const basePayload = {
  model: 'gateway-chat',
  messages: [{ role: 'user', content: 'Explain a database index.' }],
};

describe('chat completion request schema', () => {
  it('applies documented defaults for valid payload', () => {
    const parsed = chatCompletionRequestSchema.parse(basePayload);
    expect(parsed.max_tokens).toBe(128);
    expect(parsed.temperature).toBe(0.2);
    expect(parsed.stream).toBe(false);
  });

  it('rejects stream: true', () => {
    const res = chatCompletionRequestSchema.safeParse({ ...basePayload, stream: true });
    expect(res.success).toBe(false);
  });

  it('rejects unknown model aliases', () => {
    const res = chatCompletionRequestSchema.safeParse({ ...basePayload, model: 'gpt-4o' });
    expect(res.success).toBe(false);
  });

  it('rejects unknown top-level and message fields', () => {
    expect(
      chatCompletionRequestSchema.safeParse({ ...basePayload, tools: [] }).success,
    ).toBe(false);
    expect(
      chatCompletionRequestSchema.safeParse({
        model: 'gateway-chat',
        messages: [{ role: 'user', content: 'hi', image_url: 'https://example.com/a.png' }],
      }).success,
    ).toBe(false);
  });

  it('rejects combined message content over 8000 characters', () => {
    const res = chatCompletionRequestSchema.safeParse({
      model: 'gateway-chat',
      messages: [
        { role: 'system', content: 'a'.repeat(4001) },
        { role: 'user', content: 'b'.repeat(4000) },
      ],
    });
    expect(res.success).toBe(false);
  });

  it('rejects out-of-range max_tokens and temperature', () => {
    expect(
      chatCompletionRequestSchema.safeParse({ ...basePayload, max_tokens: 513 }).success,
    ).toBe(false);
    expect(
      chatCompletionRequestSchema.safeParse({ ...basePayload, max_tokens: 10.5 }).success,
    ).toBe(false);
    expect(
      chatCompletionRequestSchema.safeParse({ ...basePayload, temperature: 1.5 }).success,
    ).toBe(false);
  });
});
