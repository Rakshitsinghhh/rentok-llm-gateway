import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { DEFAULT_DEMO_MODEL, DEMO_PROVIDER_NAME } from '../providers/demo.js';

const logLevels = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

export const dbEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().trim().min(1, 'DATABASE_URL is required'),
  DATABASE_SSL: z
    .enum(['true', 'false', 'require'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true' || v === 'require')),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(50).default(5),
  DATABASE_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(30000),
  DATABASE_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(15000),
  LOG_LEVEL: z.enum(logLevels).default('info'),
});

export type DbEnv = z.infer<typeof dbEnvSchema>;

function makeBooleanString(defaultVal: 'true' | 'false') {
  return z
    .enum(['true', 'false'])
    .default(defaultVal)
    .transform((val) => val === 'true');
}

const baseAppEnvSchema = dbEnvSchema.extend({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DOCS_ENABLED: makeBooleanString('true'),
  PRIMARY_PROVIDER: z.string().trim().min(1).default('nvidia'),
  PRIMARY_BASE_URL: z.string().trim().optional().default(''),
  PRIMARY_API_KEY: z.string().trim().optional().default(''),
  PRIMARY_MODEL: z.string().trim().optional().default(''),
  FALLBACK_ENABLED: makeBooleanString('false'),
  FALLBACK_PROVIDER: z.string().trim().default('groq'),
  FALLBACK_BASE_URL: z.string().trim().optional().default(''),
  FALLBACK_API_KEY: z.string().trim().optional().default(''),
  FALLBACK_MODEL: z.string().trim().optional().default(''),
  PROVIDER_TIMEOUT_MS: z.coerce.number().int().min(100).max(120000).default(15000),
  REQUEST_DEADLINE_MS: z.coerce.number().int().min(200).max(300000).default(35000),
});

function assertDatabaseSafety(
  env: { NODE_ENV: 'development' | 'test' | 'production'; DATABASE_URL: string },
  source: NodeJS.ProcessEnv,
  ctx: z.RefinementCtx,
): void {
  if (env.NODE_ENV !== 'production') {
    return;
  }

  const testDbUrl = source.TEST_DATABASE_URL?.trim();
  if (testDbUrl && env.DATABASE_URL === testDbUrl) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['DATABASE_URL'],
      message: 'Production DATABASE_URL must not match TEST_DATABASE_URL',
    });
  }

  try {
    const dbUrl = new URL(env.DATABASE_URL);
    const dbName = dbUrl.pathname.replace(/^\//, '');
    if (dbName.endsWith('_test') || dbName === 'test') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['DATABASE_URL'],
        message: 'Production DATABASE_URL must not target a test database',
      });
    }
  } catch {
    // Non-URL strings are left to pg driver validation.
  }
}

export const appEnvSchema = baseAppEnvSchema
  .transform((env) => {
    if (env.PRIMARY_PROVIDER === DEMO_PROVIDER_NAME && !env.PRIMARY_MODEL) {
      return { ...env, PRIMARY_MODEL: DEFAULT_DEMO_MODEL };
    }
    return env;
  })
  .superRefine((env, ctx) => {
    const isProd = env.NODE_ENV === 'production';
    const isDemoPrimary = env.PRIMARY_PROVIDER === DEMO_PROVIDER_NAME;

    if (isDemoPrimary) {
      if (isProd) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['PRIMARY_PROVIDER'],
          message: 'PRIMARY_PROVIDER=demo is not allowed when NODE_ENV=production',
        });
      }
    } else {
      if (!env.PRIMARY_API_KEY) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['PRIMARY_API_KEY'],
          message: 'PRIMARY_API_KEY is required',
        });
      }
      if (!env.PRIMARY_MODEL) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['PRIMARY_MODEL'],
          message: 'PRIMARY_MODEL is required',
        });
      }
      if (!env.PRIMARY_BASE_URL) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['PRIMARY_BASE_URL'],
          message: 'PRIMARY_BASE_URL is required',
        });
      } else {
        let primaryUrl: URL;
        try {
          primaryUrl = new URL(env.PRIMARY_BASE_URL);
        } catch {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['PRIMARY_BASE_URL'],
            message: 'PRIMARY_BASE_URL must be a valid URL',
          });
          return;
        }
        if (isProd && primaryUrl.protocol !== 'https:') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['PRIMARY_BASE_URL'],
            message: 'PRIMARY_BASE_URL must use https:// in production',
          });
        }
        if (!isProd && primaryUrl.protocol !== 'https:' && primaryUrl.protocol !== 'http:') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['PRIMARY_BASE_URL'],
            message: 'PRIMARY_BASE_URL must use http:// or https://',
          });
        }
      }
    }

    if (env.REQUEST_DEADLINE_MS <= env.PROVIDER_TIMEOUT_MS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['REQUEST_DEADLINE_MS'],
        message: 'REQUEST_DEADLINE_MS must be greater than PROVIDER_TIMEOUT_MS',
      });
    }

    if (env.FALLBACK_ENABLED) {
      if (env.FALLBACK_PROVIDER === DEMO_PROVIDER_NAME && isProd) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['FALLBACK_PROVIDER'],
          message: 'FALLBACK_PROVIDER=demo is not allowed when NODE_ENV=production',
        });
      }
      if (!env.FALLBACK_PROVIDER) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['FALLBACK_PROVIDER'],
          message: 'FALLBACK_PROVIDER is required when FALLBACK_ENABLED=true',
        });
      }
      if (!env.FALLBACK_API_KEY) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['FALLBACK_API_KEY'],
          message: 'FALLBACK_API_KEY is required when FALLBACK_ENABLED=true',
        });
      }
      if (!env.FALLBACK_MODEL) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['FALLBACK_MODEL'],
          message: 'FALLBACK_MODEL is required when FALLBACK_ENABLED=true',
        });
      }
      if (!env.FALLBACK_BASE_URL) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['FALLBACK_BASE_URL'],
          message: 'FALLBACK_BASE_URL is required when FALLBACK_ENABLED=true',
        });
      } else {
        let fbUrl: URL;
        try {
          fbUrl = new URL(env.FALLBACK_BASE_URL);
        } catch {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['FALLBACK_BASE_URL'],
            message: 'FALLBACK_BASE_URL must be a valid URL',
          });
          return;
        }
        if (isProd && fbUrl.protocol !== 'https:') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['FALLBACK_BASE_URL'],
            message: 'FALLBACK_BASE_URL must use https:// in production',
          });
        }
        if (!isProd && fbUrl.protocol !== 'https:' && fbUrl.protocol !== 'http:') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['FALLBACK_BASE_URL'],
            message: 'FALLBACK_BASE_URL must use http:// or https://',
          });
        }
      }
    }
  });

export type AppEnv = z.infer<typeof appEnvSchema>;

function loadLocalEnvFileIfAllowed(source: NodeJS.ProcessEnv): void {
  if (source !== process.env || process.env.NODE_ENV === 'production') {
    return;
  }
  const envPath = path.resolve(process.cwd(), '.env');
  if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
    // Node's loadEnvFile preserves already-exported variables so process.env always wins.
    process.loadEnvFile(envPath);
  }
}

export function loadDbEnv(source: NodeJS.ProcessEnv = process.env): DbEnv {
  loadLocalEnvFileIfAllowed(source);
  return dbEnvSchema
    .superRefine((env, ctx) => assertDatabaseSafety(env, source, ctx))
    .parse(source);
}

export function loadAppEnv(source: NodeJS.ProcessEnv = process.env): AppEnv {
  loadLocalEnvFileIfAllowed(source);
  return appEnvSchema
    .superRefine((env, ctx) => assertDatabaseSafety(env, source, ctx))
    .parse(source);
}
