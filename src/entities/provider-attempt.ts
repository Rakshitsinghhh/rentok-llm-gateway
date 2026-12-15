import {
  Column,
  CreateDateColumn,
  Entity,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
  Unique,
} from 'typeorm';
import { GatewayRequest } from './gateway-request.js';

export type ProviderAttemptStatus = 'started' | 'succeeded' | 'failed';
export type UsageSource = 'reported' | 'unknown';

@Entity({ name: 'provider_attempts' })
@Unique('uq_provider_attempts_request_attempt', ['requestId', 'attemptNo'])
export class ProviderAttempt {
  @PrimaryColumn({ type: 'uuid' })
  id!: string;

  @Column({ name: 'request_id', type: 'uuid' })
  requestId!: string;

  @ManyToOne(() => GatewayRequest)
  @JoinColumn({ name: 'request_id' })
  request?: GatewayRequest;

  @Column({ name: 'attempt_no', type: 'smallint' })
  attemptNo!: number;

  @Column({ type: 'text' })
  provider!: string;

  @Column({ name: 'upstream_model', type: 'text' })
  upstreamModel!: string;

  @Column({ type: 'text' })
  status!: ProviderAttemptStatus;

  @Column({ name: 'upstream_status', type: 'integer', nullable: true })
  upstreamStatus!: number | null;

  @Column({ name: 'error_code', type: 'text', nullable: true })
  errorCode!: string | null;

  @Column({ name: 'input_tokens', type: 'integer', nullable: true })
  inputTokens!: number | null;

  @Column({ name: 'output_tokens', type: 'integer', nullable: true })
  outputTokens!: number | null;

  @Column({ name: 'input_rate', type: 'numeric', precision: 20, scale: 10, nullable: true })
  inputRate!: string | null;

  @Column({ name: 'output_rate', type: 'numeric', precision: 20, scale: 10, nullable: true })
  outputRate!: string | null;

  @Column({
    name: 'estimated_cost_usd',
    type: 'numeric',
    precision: 20,
    scale: 10,
    nullable: true,
  })
  estimatedCostUsd!: string | null;

  @Column({ name: 'usage_source', type: 'text', default: 'unknown' })
  usageSource!: UsageSource;

  @Column({ name: 'pricing_ref', type: 'text', nullable: true })
  pricingRef!: string | null;

  @CreateDateColumn({ name: 'started_at', type: 'timestamptz' })
  startedAt!: Date;

  @Column({ name: 'finished_at', type: 'timestamptz', nullable: true })
  finishedAt!: Date | null;

  @Column({ name: 'latency_ms', type: 'integer', nullable: true })
  latencyMs!: number | null;
}
