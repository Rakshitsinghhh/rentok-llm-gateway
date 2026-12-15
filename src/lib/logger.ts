import pino, { type Logger } from 'pino';

export function createLogger(level: string = 'info'): Logger {
  return pino({
    level,
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'headers.authorization',
        'headers.cookie',
        'authorization',
        'cookie',
        'apiKey',
        'api_key',
        'rawKey',
        'DATABASE_URL',
        'PRIMARY_API_KEY',
        'FALLBACK_API_KEY',
        'messages',
        'content',
        'prompt',
        '*.authorization',
        '*.cookie',
        '*.apiKey',
        '*.api_key',
        '*.rawKey',
        '*.messages',
        '*.content',
      ],
      censor: '[REDACTED]',
    },
    base: {
      service: 'rentok-llm-gateway',
    },
  });
}
