import type { MigrationInterface, QueryRunner } from 'typeorm';

export class InitialSchema1734200000000 implements MigrationInterface {
  name = 'InitialSchema1734200000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE virtual_keys (
        id uuid PRIMARY KEY,
        name text NOT NULL,
        key_prefix text NOT NULL,
        key_hash char(64) NOT NULL UNIQUE,
        active boolean NOT NULL DEFAULT true,
        request_limit integer NOT NULL CHECK (request_limit >= 0),
        requests_admitted integer NOT NULL DEFAULT 0 CHECK (requests_admitted >= 0 AND requests_admitted <= request_limit),
        created_at timestamptz NOT NULL DEFAULT now(),
        revoked_at timestamptz NULL
      )
    `);

    await queryRunner.query(`
      CREATE TABLE gateway_requests (
        id uuid PRIMARY KEY,
        key_id uuid NOT NULL REFERENCES virtual_keys(id),
        requested_model text NOT NULL,
        status text NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed')),
        final_attempt_no smallint NULL CHECK (final_attempt_no IS NULL OR final_attempt_no IN (1, 2)),
        error_code text NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        completed_at timestamptz NULL,
        CHECK (
          (status = 'pending' AND completed_at IS NULL AND final_attempt_no IS NULL)
          OR
          (status IN ('succeeded', 'failed') AND completed_at IS NOT NULL)
        )
      )
    `);

    await queryRunner.query(`
      CREATE INDEX idx_gateway_requests_key_created
      ON gateway_requests (key_id, created_at)
    `);

    await queryRunner.query(`
      CREATE TABLE provider_attempts (
        id uuid PRIMARY KEY,
        request_id uuid NOT NULL REFERENCES gateway_requests(id),
        attempt_no smallint NOT NULL CHECK (attempt_no IN (1, 2)),
        provider text NOT NULL,
        upstream_model text NOT NULL,
        status text NOT NULL CHECK (status IN ('started', 'succeeded', 'failed')),
        upstream_status integer NULL,
        error_code text NULL,
        input_tokens integer NULL CHECK (input_tokens IS NULL OR input_tokens >= 0),
        output_tokens integer NULL CHECK (output_tokens IS NULL OR output_tokens >= 0),
        input_rate numeric(20, 10) NULL CHECK (input_rate IS NULL OR input_rate >= 0),
        output_rate numeric(20, 10) NULL CHECK (output_rate IS NULL OR output_rate >= 0),
        estimated_cost_usd numeric(20, 10) NULL CHECK (estimated_cost_usd IS NULL OR estimated_cost_usd >= 0),
        usage_source text NOT NULL DEFAULT 'unknown' CHECK (usage_source IN ('reported', 'unknown')),
        pricing_ref text NULL,
        started_at timestamptz NOT NULL DEFAULT now(),
        finished_at timestamptz NULL,
        latency_ms integer NULL CHECK (latency_ms IS NULL OR latency_ms >= 0),
        CONSTRAINT uq_provider_attempts_request_attempt UNIQUE (request_id, attempt_no)
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS provider_attempts`);
    await queryRunner.query(`DROP INDEX IF EXISTS idx_gateway_requests_key_created`);
    await queryRunner.query(`DROP TABLE IF EXISTS gateway_requests`);
    await queryRunner.query(`DROP TABLE IF EXISTS virtual_keys`);
  }
}
