import 'reflect-metadata';
import { z } from 'zod';
import { loadDbEnv } from '../config/env.js';
import { createDataSourceFromEnv } from '../db/data-source.js';
import { formatDatabaseError } from '../lib/db-error.js';
import { KeysRepository } from '../repositories/keys-repository.js';

function parseArgs(argv: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg || !arg.startsWith('--')) {
      continue;
    }
    const key = arg.slice(2);
    const val = argv[i + 1];
    if (val !== undefined && !val.startsWith('--')) {
      result[key] = val;
      i += 1;
    }
  }
  return result;
}

const createArgsSchema = z.object({
  name: z.string().trim().min(1, '--name is required'),
  limit: z.coerce.number().int().min(0, '--limit must be a non-negative integer'),
});

const revokeArgsSchema = z.object({
  id: z.string().uuid('--id must be a valid UUID'),
});

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);

  if (command !== 'create' && command !== 'revoke') {
    console.error('Usage: keys.ts <create --name <name> --limit <int> | revoke --id <uuid>>');
    process.exit(1);
  }

  const env = loadDbEnv();
  const dataSource = createDataSourceFromEnv(env);

  try {
    await dataSource.initialize();
    const repo = new KeysRepository(dataSource);

    if (command === 'create') {
      const parsed = createArgsSchema.parse(args);
      const created = await repo.createKey(parsed.name, parsed.limit);
      console.log(
        JSON.stringify(
          {
            id: created.id,
            name: created.name,
            key_prefix: created.keyPrefix,
            request_limit: created.requestLimit,
            key: created.rawKey,
            created_at: created.createdAt.toISOString(),
            warning: 'Store this key securely now. It cannot be recovered again.',
          },
          null,
          2,
        ),
      );
      return;
    }

    const parsed = revokeArgsSchema.parse(args);
    const outcome = await repo.revokeKey(parsed.id);
    console.log(JSON.stringify({ id: parsed.id, status: outcome.status }, null, 2));
    if (outcome.status === 'not_found') {
      process.exitCode = 1;
    }
  } finally {
    if (dataSource.isInitialized) {
      await dataSource.destroy().catch(() => undefined);
    }
  }
}

main().catch((err) => {
  console.error(
    JSON.stringify({
      event: 'key_cli_failed',
      error: formatDatabaseError(err),
    }),
  );
  process.exit(1);
});
