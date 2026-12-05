import { Entity, PrimaryColumn, Column, CreateDateColumn, Index } from 'typeorm';

/**
 * One "Run command" in an app's container (lib/app-command.ts): who ran what, where, when, the
 * exit code and the captured output (capped). The Job in the environment namespace is temporary;
 * this row is the history.
 */
@Entity('app_command_runs')
@Index('app_command_runs_environment_created', ['environmentId', 'createdAt'])
@Index('app_command_runs_status', ['status'])
export class AppCommandRun {
  @PrimaryColumn('uuid') id: string;
  @Column({ type: 'uuid', name: 'project_id' }) projectId: string;
  @Column({ type: 'uuid', name: 'environment_id' }) environmentId: string;
  @Column({ type: 'uuid', nullable: true, name: 'user_id' }) userId: string | null;
  @Column({ type: 'varchar', length: 255, nullable: true, name: 'user_email' }) userEmail: string | null;
  @Column({ type: 'varchar', length: 100 }) namespace: string;
  @Column({ type: 'varchar', length: 253 }) workload: string;
  @Column({ type: 'varchar', length: 63 }) container: string;
  @Column({ type: 'text' }) image: string;
  @Column({ type: 'jsonb' }) argv: string[];
  @Column({ type: 'boolean', default: false }) shell: boolean;
  @Column({ type: 'integer', name: 'timeout_seconds' }) timeoutSeconds: number;
  @Column({ type: 'varchar', length: 63, name: 'job_name' }) jobName: string;
  @Column({ type: 'varchar', length: 20, default: 'pending' }) status: string;
  @Column({ type: 'integer', nullable: true, name: 'exit_code' }) exitCode: number | null;
  @Column({ type: 'text', nullable: true }) reason: string | null;
  @Column({ type: 'text', default: '' }) logs: string;
  @Column({ type: 'boolean', default: false }) truncated: boolean;
  @Column({ type: 'timestamp', nullable: true, name: 'started_at' }) startedAt: Date | null;
  @Column({ type: 'timestamp', nullable: true, name: 'finished_at' }) finishedAt: Date | null;
  @CreateDateColumn({ name: 'created_at' }) createdAt: Date;
}
