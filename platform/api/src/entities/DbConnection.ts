import {
  Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn
} from 'typeorm';

export enum DbType {
  POSTGRES = 'postgres',
  MONGO = 'mongo',
  REDIS = 'redis',
}

export enum DbConnectionStatus {
  CONNECTED = 'connected',
  DEGRADED = 'degraded',
  DISCONNECTED = 'disconnected',
}

@Entity('db_connections')
export class DbConnection {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid', nullable: true, name: 'registration_id' })
  registrationId: string | null;

  @Column({ type: 'uuid', name: 'project_id' })
  projectId: string;

  @Column({ type: 'enum', enum: DbType, name: 'db_type' })
  dbType: DbType;

  /** Environment the database belongs to (set for databases Cairn provisioned). */
  @Column({ type: 'uuid', nullable: true, name: 'environment_id' })
  environmentId: string | null;

  /** Display name, e.g. the database name. */
  @Column({ type: 'varchar', length: 120, nullable: true })
  name: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  host: string | null;

  @Column({ type: 'int', nullable: true })
  port: number | null;

  @Column({ type: 'varchar', length: 120, nullable: true, name: 'database_name' })
  databaseName: string | null;

  /**
   * Key of the project secret (in this environment) that holds the password, e.g. POSTGRES_PASSWORD.
   * The password itself is never stored on this row.
   */
  @Column({ type: 'varchar', length: 120, nullable: true, name: 'secret_ref' })
  secretRef: string | null;

  @Column({ type: 'int', default: 10, name: 'pool_size' })
  poolSize: number;

  @Column({ type: 'int', default: 0, name: 'active_count' })
  activeCount: number;

  @Column({ type: 'int', default: 0, name: 'idle_count' })
  idleCount: number;

  @Column({ type: 'enum', enum: DbConnectionStatus })
  status: DbConnectionStatus;

  @Column({ type: 'timestamp', nullable: true, name: 'last_heartbeat' })
  lastHeartbeat: Date | null;

  @Column({ type: 'jsonb', nullable: true })
  metrics: Record<string, unknown> | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
