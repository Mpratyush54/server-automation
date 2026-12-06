import {
  Entity, PrimaryGeneratedColumn, Column, ManyToOne, JoinColumn, CreateDateColumn
} from 'typeorm';
import { Project } from './Project';
import type { AutoscalingSettings } from '../lib/autoscaling';
import type { ContainerResources } from '../lib/app-resources';

export enum EnvironmentName {
  PREVIEW = 'preview',
  STAGING = 'staging',
  PRODUCTION = 'production',
}

@Entity('environments')
export class Environment {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 50 })
  name: EnvironmentName;

  @Column({ type: 'varchar', length: 100 })
  namespace: string;

  /** The host the environment is served at: the custom domain when set, else <namespace>.<project domain>. */
  @Column({ type: 'varchar', length: 200 })
  domain: string;

  /** Custom host for this environment (e.g. app.example.com); null uses <namespace>.<project domain> (lib/environment-domain.ts). */
  @Column({ type: 'varchar', length: 200, nullable: true, name: 'custom_domain' })
  customDomain: string | null;

  @Column({ type: 'uuid', name: 'project_id' })
  projectId: string;

  @ManyToOne(() => Project, (project) => project.environments)
  @JoinColumn({ name: 'project_id' })
  project: Project;

  @Column({ type: 'boolean', default: true, name: 'is_active' })
  isActive: boolean;

  @Column({ type: 'jsonb', nullable: true })
  autoscaling: AutoscalingSettings | null;

  /** CPU and memory for Cairn-generated workloads (source builds, previews); null: built-in values. */
  @Column({ type: 'jsonb', nullable: true })
  resources: ContainerResources | null;

  @Column({ type: 'boolean', default: false, name: 'build_on_push' })
  buildOnPush: boolean;

  @Column({ type: 'varchar', length: 200, nullable: true, name: 'build_branch' })
  buildBranch: string | null;

  @Column({ type: 'text', nullable: true, name: 'source_image' })
  sourceImage: string | null;

  /** Argo CD source path for this environment (lib/deploy-folder.ts); null keeps the Application's path. */
  @Column({ type: 'varchar', length: 255, nullable: true, name: 'deploy_folder' })
  deployFolder: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}
