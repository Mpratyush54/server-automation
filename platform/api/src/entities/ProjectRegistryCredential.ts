import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn, Index } from 'typeorm';

/**
 * Image pull credential of a project for a private container registry (for example ghcr.io with
 * a token that has read:packages). One per project. The token column holds an `encryptValue()`
 * payload (SECRETS_ENCRYPTION_KEY, falling back to JWT_SECRET, as for GitHub App keys) and is
 * never returned by any endpoint. On deploy it is written as the `cairn-registry`
 * kubernetes.io/dockerconfigjson Secret into each environment namespace (lib/env-secrets.ts).
 */
@Entity('project_registry_credentials')
@Index('project_registry_credentials_project', ['projectId'], { unique: true })
export class ProjectRegistryCredential {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid', name: 'project_id' })
  projectId: string;

  /** Registry host as it appears in image references, e.g. ghcr.io or registry.example.com:5000. */
  @Column({ type: 'varchar', length: 255, name: 'registry_host' })
  registryHost: string;

  @Column({ type: 'varchar', length: 255 })
  username: string;

  @Column({ type: 'text', name: 'token_enc' })
  tokenEnc: string;

  /**
   * Extra Secret names the credential is also written under in every environment namespace (for
   * manifests that set their own imagePullSecrets, e.g. `ghcr-pull`). Null: none.
   */
  @Column({ type: 'jsonb', nullable: true, name: 'extra_secret_names' })
  extraSecretNames: string[] | null;

  @Column({ type: 'uuid', nullable: true, name: 'updated_by' })
  updatedBy: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
