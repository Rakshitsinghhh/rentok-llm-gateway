import type { DataSource } from 'typeorm';
import { describe, expect, it } from 'vitest';
import { parsePostgresMutationResult } from '../../src/lib/typeorm-result.js';
import { GatewayRepository } from '../../src/repositories/gateway-repository.js';

describe('parsePostgresMutationResult and fail-closed admission', () => {
  it('parses TypeORM PostgreSQL [rows, affected] tuples', () => {
    expect(parsePostgresMutationResult<{ id: string }>([[], 0])).toEqual({
      rows: [],
      affected: 0,
    });
    expect(parsePostgresMutationResult<{ id: string }>([[{ id: 'k1' }], 1])).toEqual({
      rows: [{ id: 'k1' }],
      affected: 1,
    });
  });

  it('throws on unexpected mutation result shapes', () => {
    expect(() => parsePostgresMutationResult(null)).toThrow(/Unexpected PostgreSQL mutation result/);
    expect(() => parsePostgresMutationResult([])).toThrow(/Unexpected PostgreSQL mutation result/);
    expect(() => parsePostgresMutationResult([{ id: 'k1' }])).toThrow(
      /Unexpected PostgreSQL mutation result/,
    );
    expect(() => parsePostgresMutationResult([[], '0'])).toThrow(
      /Unexpected PostgreSQL mutation result/,
    );
  });

  it('fails closed in admitRequest without inserting if UPDATE returns mismatched counts', async () => {
    let insertCalled = false;
    const fakeManager = {
      query: async (sql: string) => {
        if (sql.startsWith('UPDATE virtual_keys')) {
          // Malformed driver mismatch: 1 row returned but affected=0.
          return [[{ id: 'k1', requests_admitted: 1, request_limit: 1 }], 0];
        }
        insertCalled = true;
        return [];
      },
    };
    const fakeDataSource = {
      transaction: async (fn: (m: typeof fakeManager) => Promise<unknown>) => fn(fakeManager),
    } as unknown as DataSource;

    const repo = new GatewayRepository(fakeDataSource);
    await expect(repo.admitRequest('k1', 'req-1', 'gateway-chat')).rejects.toThrow(
      /Unexpected admission UPDATE confirmation/,
    );
    expect(insertCalled).toBe(false);
  });
});
