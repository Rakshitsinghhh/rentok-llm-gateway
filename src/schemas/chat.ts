import { z } from 'zod';
import { PUBLIC_MODEL_ALIAS } from '../config/models.js';

export const CHAT_MESSAGE_ROLES = ['system', 'user', 'assistant'] as const;
export const MIN_MESSAGES = 1;
export const MAX_MESSAGES = 20;
export const MAX_TOTAL_MESSAGE_CHARS = 8000;
export const MIN_MAX_TOKENS = 1;
export const MAX_MAX_TOKENS = 512;
export const DEFAULT_MAX_TOKENS = 128;
export const MIN_TEMPERATURE = 0;
export const MAX_TEMPERATURE = 1;
export const DEFAULT_TEMPERATURE = 0.2;
export const JSON_BODY_LIMIT = '64kb' as const;
export const JSON_BODY_LIMIT_BYTES = 64 * 1024;

export const chatMessageSchema = z
  .object({
    role: z.enum(CHAT_MESSAGE_ROLES),
    content: z.string().min(1, 'Message content must be a non-empty string'),
  })
  .strict();

export const chatCompletionRequestSchema = z
  .object({
    model: z.literal(PUBLIC_MODEL_ALIAS),
    messages: z
      .array(chatMessageSchema)
      .min(MIN_MESSAGES, `At least ${MIN_MESSAGES} message is required`)
      .max(MAX_MESSAGES, `At most ${MAX_MESSAGES} messages are allowed`)
      .refine(
        (msgs) => msgs.reduce((sum, m) => sum + m.content.length, 0) <= MAX_TOTAL_MESSAGE_CHARS,
        `Combined message content cannot exceed ${MAX_TOTAL_MESSAGE_CHARS} characters`,
      ),
    max_tokens: z
      .number()
      .int()
      .min(MIN_MAX_TOKENS)
      .max(MAX_MAX_TOKENS)
      .default(DEFAULT_MAX_TOKENS),
    temperature: z
      .number()
      .min(MIN_TEMPERATURE)
      .max(MAX_TEMPERATURE)
      .default(DEFAULT_TEMPERATURE),
    stream: z.literal(false).optional().default(false),
  })
  .strict();

export type ChatCompletionRequest = z.infer<typeof chatCompletionRequestSchema>;
export type ChatMessage = z.infer<typeof chatMessageSchema>;

export interface ChatCompletionResponse {
  id: string;
  object: 'chat.completion';
  created: number;
  model: typeof PUBLIC_MODEL_ALIAS;
  choices: [
    {
      index: 0;
      message: {
        role: 'assistant';
        content: string;
      };
      finish_reason: string;
    },
  ];
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  } | null;
  gateway: {
    provider: string;
    upstream_model: string;
    fallback_used: boolean;
    accounting_complete: boolean;
  };
}
