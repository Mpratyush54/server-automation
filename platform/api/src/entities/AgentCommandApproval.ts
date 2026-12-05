import {
  Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn, ManyToOne, JoinColumn, Index
} from 'typeorm';
import { User } from './User';
import { AgentToken } from './AgentToken';

export type AgentCommandRiskLevel = 'read' | 'mutating' | 'destructive' | 'denied';
export type AgentCommandApprovalStatus = 'pending' | 'approved' | 'rejected' | 'executed' | 'expired' | 'failed';
/** `command`: a guarded shell command. `action`: a typed action (deploy, rollback, ...; lib/agent-actions.ts). */
export type AgentApprovalKind = 'command' | 'action';

@Entity('agent_command_approvals')
export class AgentCommandApproval {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** Shell command, or for typed actions a one-line summary shown to approvers. */
  @Column({ type: 'text' })
  command: string;

  @Column({ type: 'varchar', length: 32, default: 'command' })
  kind: AgentApprovalKind;

  /** Typed actions only: deploy, rollback, env.set, env.unset, deploy_folder.set, autoscaling.set. */
  @Column({ type: 'varchar', length: 64, nullable: true, name: 'action_type' })
  actionType: string | null;

  /** Typed actions only: validated parameters. Never contains a variable value. */
  @Column({ type: 'jsonb', nullable: true, name: 'action_params' })
  actionParams: Record<string, unknown> | null;

  /**
   * Typed actions only: write-only value (environment variable), encrypted with
   * SECRETS_ENCRYPTION_KEY. Never returned by the API; cleared once the action is decided.
   */
  @Column({ type: 'text', nullable: true, name: 'action_value_enc' })
  actionValueEnc: string | null;

  @Column({ type: 'uuid', nullable: true, name: 'project_id' })
  projectId: string | null;

  /** The person the agent acts for (token owner or connection approver); typed actions run as them. */
  @Column({ type: 'uuid', nullable: true, name: 'on_behalf_of_user_id' })
  onBehalfOfUserId: string | null;

  @Column({ type: 'varchar', length: 32, name: 'risk_level' })
  riskLevel: AgentCommandRiskLevel;

  @Index()
  @Column({ type: 'varchar', length: 32, default: 'pending' })
  status: AgentCommandApprovalStatus;

  @Column({ type: 'text', nullable: true })
  reason: string | null;

  @Column({ type: 'varchar', length: 200, nullable: true, name: 'matched_policy' })
  matchedPolicy: string | null;

  @Column({ type: 'uuid', nullable: true, name: 'requested_by_agent_token_id' })
  requestedByAgentTokenId: string | null;

  @ManyToOne(() => AgentToken, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'requested_by_agent_token_id' })
  requestedByAgentToken: AgentToken | null;

  /** Set when a connected assistant (remote MCP grant) asked; mcp_grants.id, no foreign key. */
  @Column({ type: 'uuid', nullable: true, name: 'requested_by_mcp_grant_id' })
  requestedByMcpGrantId: string | null;

  @Column({ type: 'uuid', nullable: true, name: 'requested_by_user_id' })
  requestedByUserId: string | null;

  @ManyToOne(() => User, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'requested_by_user_id' })
  requestedByUser: User | null;

  @Column({ type: 'uuid', nullable: true, name: 'approved_by_user_id' })
  approvedByUserId: string | null;

  @ManyToOne(() => User, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'approved_by_user_id' })
  approvedByUser: User | null;

  @Column({ type: 'uuid', nullable: true, name: 'rejected_by_user_id' })
  rejectedByUserId: string | null;

  @Column({ type: 'timestamp', nullable: true, name: 'approval_expires_at' })
  approvalExpiresAt: Date | null;

  @Column({ type: 'timestamp', nullable: true, name: 'executed_at' })
  executedAt: Date | null;

  @Column({ type: 'jsonb', nullable: true })
  result: Record<string, unknown> | null;

  @Column({ type: 'jsonb', nullable: true })
  metadata: Record<string, unknown> | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
