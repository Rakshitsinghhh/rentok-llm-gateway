import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { VirtualKey } from './virtual-key.js';

export type GatewayRequestStatus = 'pending' | 'succeeded' | 'failed';

@Entity({ name: 'gateway_requests' })
@Index('idx_gateway_requests_key_created', ['keyId', 'createdAt'])
export class GatewayRequest {
  @PrimaryColumn({ type: 'uuid' })
  id!: string;

  @Column({ name: 'key_id', type: 'uuid' })
  keyId!: string;

  @ManyToOne(() => VirtualKey)
  @JoinColumn({ name: 'key_id' })
  key?: VirtualKey;

  @Column({ name: 'requested_model', type: 'text' })
  requestedModel!: string;

  @Column({ type: 'text' })
  status!: GatewayRequestStatus;

  @Column({ name: 'final_attempt_no', type: 'smallint', nullable: true })
  finalAttemptNo!: number | null;

  @Column({ name: 'error_code', type: 'text', nullable: true })
  errorCode!: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @Column({ name: 'completed_at', type: 'timestamptz', nullable: true })
  completedAt!: Date | null;
}
