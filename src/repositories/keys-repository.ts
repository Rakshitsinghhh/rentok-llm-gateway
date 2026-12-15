import crypto from 'node:crypto';
import type { DataSource } from 'typeorm';
import { VirtualKey } from '../entities/virtual-key.js';
import { generateVirtualKey } from '../lib/keys.js';
import { parsePostgresMutationResult } from '../lib/typeorm-result.js';

export interface ActiveKeyRecord {
  id: string;
  name: string;
  keyPrefix: string;
}

export interface CreatedKeyResult {
  id: string;
  name: string;
  keyPrefix: string;
  requestLimit: number;
  rawKey: string;
  createdAt: Date;
}

export class KeysRepository {
  constructor(private readonly dataSource: DataSource) {}

  async findActiveByHash(keyHash: string): Promise<ActiveKeyRecord | null> {
    const rows = await this.dataSource.query<Array<{ id: string; name: string; key_prefix: string }>>(
      `SELECT id, name, key_prefix
       FROM virtual_keys
       WHERE key_hash = $1 AND active = TRUE
       LIMIT 1`,
      [keyHash],
    );
    const row = rows[0];
    if (!row) {
      return null;
    }
    return {
      id: row.id,
      name: row.name,
      keyPrefix: row.key_prefix,
    };
  }

  async createKey(name: string, requestLimit: number): Promise<CreatedKeyResult> {
    if (!Number.isInteger(requestLimit) || requestLimit < 0) {
      throw new Error('requestLimit must be a non-negative integer');
    }
    const trimmedName = name.trim();
    if (!trimmedName) {
      throw new Error('name must be non-empty');
    }

    const id = crypto.randomUUID();
    const generated = generateVirtualKey();
    const repo = this.dataSource.getRepository(VirtualKey);
    const entity = repo.create({
      id,
      name: trimmedName,
      keyPrefix: generated.keyPrefix,
      keyHash: generated.keyHash,
      active: true,
      requestLimit,
      requestsAdmitted: 0,
      revokedAt: null,
    });
    const saved = await repo.save(entity);

    return {
      id: saved.id,
      name: saved.name,
      keyPrefix: saved.keyPrefix,
      requestLimit: saved.requestLimit,
      rawKey: generated.rawKey,
      createdAt: saved.createdAt,
    };
  }

  async revokeKey(id: string): Promise<{ status: 'revoked' | 'already_revoked' | 'not_found' }> {
    const rawUpdated = await this.dataSource.query(
      `UPDATE virtual_keys
       SET active = FALSE, revoked_at = now()
       WHERE id = $1 AND active = TRUE
       RETURNING id`,
      [id],
    );
    const { rows, affected } = parsePostgresMutationResult<{ id: string }>(rawUpdated);
    if (affected === 1 && rows.length === 1) {
      return { status: 'revoked' };
    }
    if (affected !== 0 || rows.length !== 0) {
      throw new Error(`Unexpected revocation result for key ${id}`);
    }

    const existing = await this.dataSource.query<Array<{ id: string }>>(
      `SELECT id FROM virtual_keys WHERE id = $1 LIMIT 1`,
      [id],
    );
    if (existing.length > 0) {
      return { status: 'already_revoked' };
    }
    return { status: 'not_found' };
  }
}
