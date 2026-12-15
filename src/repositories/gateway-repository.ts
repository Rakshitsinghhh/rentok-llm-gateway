import crypto from 'node:crypto';
import type { DataSource } from 'typeorm';
import type { GatewayRequestStatus } from '../entities/gateway-request.js';
import type { ProviderAttemptStatus, UsageSource } from '../entities/provider-attempt.js';
import type { GatewayErrorCode } from '../lib/errors.js';
import { parsePostgresMutationResult } from '../lib/typeorm-result.js';

export type AdmissionResult =
  | { admitted: true }
  | { admitted: false; reason: 'inactive_or_missing' | 'budget_exceeded' };

export interface StartAttemptParams {
  requestId: string;
  attemptNo: 1 | 2;
  provider: string;
  upstreamModel: string;
  inputRate: string | null;
  outputRate: string | null;
  pricingRef: string | null;
}

export interface FinishAttemptFields {
  attemptId: string;
  status: Extract<ProviderAttemptStatus, 'succeeded' | 'failed'>;
  upstreamStatus: number | null;
  errorCode: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  estimatedCostUsd: string | null;
  usageSource: UsageSource;
  latencyMs: number;
}

export interface FinalizeRequestParams {
  requestId: string;
  requestStatus: Extract<GatewayRequestStatus, 'succeeded' | 'failed'>;
  finalAttemptNo: 1 | 2;
  requestErrorCode: GatewayErrorCode | null;
  attempt: FinishAttemptFields;
}

export interface KeyUsageSummary {
  key_id: string;
  budget_type: 'lifetime_requests';
  limit: number;
  admitted: number;
  remaining: number;
  succeeded: number;
  failed: number;
  pending: number;
  provider_attempts: number;
  known_input_tokens: number;
  known_output_tokens: number;
  known_estimated_cost_usd: string;
  unknown_cost_attempts: number;
  unknown_usage_attempts: number;
  accounting_complete: boolean;
}

export class GatewayRepository {
  constructor(private readonly dataSource: DataSource) {}

  async checkReadiness(): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
      await Promise.race([
        this.dataSource.query('SELECT 1'),
        new Promise<never>((_resolve, reject) => {
          controller.signal.addEventListener('abort', () => {
            reject(new Error('Database readiness check timed out'));
          });
        }),
      ]);
      return true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Atomically consumes one lifetime request unit and inserts the pending logical request.
   * PostgreSQL Read Committed row locks serialize concurrent updates on the same virtual_keys row.
   */
  async admitRequest(
    keyId: string,
    requestId: string,
    requestedModel: string,
  ): Promise<AdmissionResult> {
    return this.dataSource.transaction(async (manager) => {
      const rawUpdated = await manager.query(
        `UPDATE virtual_keys
         SET requests_admitted = requests_admitted + 1
         WHERE id = $1
           AND active = TRUE
           AND requests_admitted < request_limit
         RETURNING id, requests_admitted, request_limit`,
        [keyId],
      );

      const { rows: updatedRows, affected } = parsePostgresMutationResult<{
        id: string;
        requests_admitted: number;
        request_limit: number;
      }>(rawUpdated);

      if (affected === 0 && updatedRows.length === 0) {
        const lookup = await manager.query<Array<{ active: boolean }>>(
          `SELECT active FROM virtual_keys WHERE id = $1 LIMIT 1`,
          [keyId],
        );
        const keyRow = lookup[0];
        if (!keyRow || !keyRow.active) {
          return { admitted: false, reason: 'inactive_or_missing' };
        }
        return { admitted: false, reason: 'budget_exceeded' };
      }

      const admittedRow = updatedRows[0];
      if (
        affected !== 1 ||
        updatedRows.length !== 1 ||
        !admittedRow ||
        admittedRow.id !== keyId ||
        admittedRow.requests_admitted > admittedRow.request_limit
      ) {
        throw new Error(`Unexpected admission UPDATE confirmation for key ${keyId}`);
      }

      await manager.query(
        `INSERT INTO gateway_requests (id, key_id, requested_model, status, created_at)
         VALUES ($1, $2, $3, 'pending', now())`,
        [requestId, keyId, requestedModel],
      );

      return { admitted: true };
    });
  }

  async startAttempt(params: StartAttemptParams): Promise<string> {
    const attemptId = crypto.randomUUID();
    await this.dataSource.query(
      `INSERT INTO provider_attempts (
         id, request_id, attempt_no, provider, upstream_model,
         status, input_rate, output_rate, usage_source, pricing_ref, started_at
       )
       VALUES ($1, $2, $3, $4, $5, 'started', $6, $7, 'unknown', $8, now())`,
      [
        attemptId,
        params.requestId,
        params.attemptNo,
        params.provider,
        params.upstreamModel,
        params.inputRate,
        params.outputRate,
        params.pricingRef,
      ],
    );
    return attemptId;
  }

  async finishAttemptOnly(fields: FinishAttemptFields): Promise<void> {
    const result = await this.dataSource.query(
      `UPDATE provider_attempts
       SET status = $2,
           upstream_status = $3,
           error_code = $4,
           input_tokens = $5,
           output_tokens = $6,
           estimated_cost_usd = $7,
           usage_source = $8,
           finished_at = now(),
           latency_ms = $9
       WHERE id = $1 AND status = 'started'`,
      [
        fields.attemptId,
        fields.status,
        fields.upstreamStatus,
        fields.errorCode,
        fields.inputTokens,
        fields.outputTokens,
        fields.estimatedCostUsd,
        fields.usageSource,
        fields.latencyMs,
      ],
    );

    if (parsePostgresMutationResult(result).affected !== 1) {
      throw new Error(`Expected exactly 1 started attempt row updated for ${fields.attemptId}`);
    }
  }

  async finalizeRequestWithAttempt(params: FinalizeRequestParams): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const attemptResult = await manager.query(
        `UPDATE provider_attempts
         SET status = $2,
             upstream_status = $3,
             error_code = $4,
             input_tokens = $5,
             output_tokens = $6,
             estimated_cost_usd = $7,
             usage_source = $8,
             finished_at = now(),
             latency_ms = $9
         WHERE id = $1 AND status = 'started'`,
        [
          params.attempt.attemptId,
          params.attempt.status,
          params.attempt.upstreamStatus,
          params.attempt.errorCode,
          params.attempt.inputTokens,
          params.attempt.outputTokens,
          params.attempt.estimatedCostUsd,
          params.attempt.usageSource,
          params.attempt.latencyMs,
        ],
      );

      if (parsePostgresMutationResult(attemptResult).affected !== 1) {
        throw new Error(
          `Expected exactly 1 started attempt row updated for ${params.attempt.attemptId}`,
        );
      }

      const reqResult = await manager.query(
        `UPDATE gateway_requests
         SET status = $2,
             final_attempt_no = $3,
             error_code = $4,
             completed_at = now()
         WHERE id = $1 AND status = 'pending'`,
        [params.requestId, params.requestStatus, params.finalAttemptNo, params.requestErrorCode],
      );

      if (parsePostgresMutationResult(reqResult).affected !== 1) {
        throw new Error(
          `Expected exactly 1 pending gateway_requests row updated for ${params.requestId}`,
        );
      }
    });
  }

  async finalizeRequestWithoutAttempt(
    requestId: string,
    errorCode: GatewayErrorCode,
    finalAttemptNo: 1 | null = null,
  ): Promise<void> {
    const reqResult = await this.dataSource.query(
      `UPDATE gateway_requests
       SET status = 'failed',
           final_attempt_no = $2,
           error_code = $3,
           completed_at = now()
       WHERE id = $1 AND status = 'pending'`,
      [requestId, finalAttemptNo, errorCode],
    );

    if (parsePostgresMutationResult(reqResult).affected !== 1) {
      throw new Error(`Expected exactly 1 pending gateway_requests row updated for ${requestId}`);
    }
  }

  async getKeyUsage(keyId: string): Promise<KeyUsageSummary | null> {
    const rows = await this.dataSource.query<
      Array<{
        key_id: string;
        active: boolean;
        request_limit: number;
        requests_admitted: number;
        succeeded: number;
        failed: number;
        pending: number;
        provider_attempts: number;
        known_input_tokens: string | number;
        known_output_tokens: string | number;
        known_estimated_cost_usd: string;
        started_attempts: number;
        unknown_usage_attempts: number;
        unknown_cost_attempts: number;
      }>
    >(
      `WITH key_row AS (
         SELECT id, active, request_limit, requests_admitted
         FROM virtual_keys
         WHERE id = $1
       ),
       req_agg AS (
         SELECT
           COUNT(*) FILTER (WHERE status = 'succeeded')::int AS succeeded,
           COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
           COUNT(*) FILTER (WHERE status = 'pending')::int AS pending
         FROM gateway_requests
         WHERE key_id = $1
       ),
       att_agg AS (
         SELECT
           COUNT(pa.id)::int AS provider_attempts,
           COALESCE(SUM(pa.input_tokens), 0)::bigint AS known_input_tokens,
           COALESCE(SUM(pa.output_tokens), 0)::bigint AS known_output_tokens,
           COALESCE(SUM(pa.estimated_cost_usd), 0)::numeric(20, 10) AS known_estimated_cost_usd,
           COUNT(pa.id) FILTER (WHERE pa.status = 'started')::int AS started_attempts,
           COUNT(pa.id) FILTER (
             WHERE pa.usage_source = 'unknown'
                OR pa.input_tokens IS NULL
                OR pa.output_tokens IS NULL
           )::int AS unknown_usage_attempts,
           COUNT(pa.id) FILTER (WHERE pa.estimated_cost_usd IS NULL)::int AS unknown_cost_attempts
         FROM provider_attempts pa
         INNER JOIN gateway_requests gr ON gr.id = pa.request_id
         WHERE gr.key_id = $1
       )
       SELECT
         k.id AS key_id,
         k.active,
         k.request_limit,
         k.requests_admitted,
         r.succeeded,
         r.failed,
         r.pending,
         a.provider_attempts,
         a.known_input_tokens,
         a.known_output_tokens,
         a.known_estimated_cost_usd::text AS known_estimated_cost_usd,
         a.started_attempts,
         a.unknown_usage_attempts,
         a.unknown_cost_attempts
       FROM key_row k
       CROSS JOIN req_agg r
       CROSS JOIN att_agg a`,
      [keyId],
    );

    const row = rows[0];
    if (!row || !row.active) {
      return null;
    }

    const remaining = Math.max(0, row.request_limit - row.requests_admitted);
    const accountingComplete =
      row.pending === 0 &&
      row.started_attempts === 0 &&
      row.unknown_usage_attempts === 0 &&
      row.unknown_cost_attempts === 0;

    return {
      key_id: row.key_id,
      budget_type: 'lifetime_requests',
      limit: row.request_limit,
      admitted: row.requests_admitted,
      remaining,
      succeeded: row.succeeded,
      failed: row.failed,
      pending: row.pending,
      provider_attempts: row.provider_attempts,
      known_input_tokens: Number(row.known_input_tokens),
      known_output_tokens: Number(row.known_output_tokens),
      known_estimated_cost_usd: row.known_estimated_cost_usd,
      unknown_cost_attempts: row.unknown_cost_attempts,
      unknown_usage_attempts: row.unknown_usage_attempts,
      accounting_complete: accountingComplete,
    };
  }
}
