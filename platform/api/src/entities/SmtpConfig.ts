import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn } from 'typeorm';
import { smtpSecretTransformer } from '../lib/smtp-secrets';

export enum SmtpProvider {
  CUSTOM = 'custom',
  SES = 'ses',
  SENDGRID = 'sendgrid',
  MAILGUN = 'mailgun',
}

@Entity('smtp_configs')
export class SmtpConfig {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 100 })
  name: string;

  @Column({ type: 'enum', enum: SmtpProvider, default: SmtpProvider.CUSTOM })
  provider: SmtpProvider;

  @Column({ type: 'varchar', length: 255, nullable: true })
  host: string | null;

  @Column({ type: 'int', nullable: true })
  port: number | null;

  @Column({ type: 'boolean', default: true })
  secure: boolean;

  @Column({ type: 'varchar', length: 255, nullable: true })
  username: string | null;

  /** Encrypted at rest (lib/smtp-secrets); legacy plaintext rows are still readable. */
  @Column({ type: 'text', nullable: true, transformer: smtpSecretTransformer })
  password: string | null;

  @Column({ type: 'text', nullable: true, name: 'api_key', transformer: smtpSecretTransformer })
  apiKey: string | null;

  @Column({ type: 'varchar', length: 255, name: 'from_email' })
  fromEmail: string;

  @Column({ type: 'varchar', length: 255, name: 'from_name', nullable: true })
  fromName: string | null;

  @Column({ type: 'boolean', default: false, name: 'is_default' })
  isDefault: boolean;

  /** Custom servers: starttls | tls | none (lib/smtp-service.ts tlsSettings). Null: legacy `secure`. */
  @Column({ type: 'varchar', length: 16, name: 'tls_mode', nullable: true })
  tlsMode: 'starttls' | 'tls' | 'none' | null;

  @Column({ type: 'varchar', length: 255, name: 'reply_to', nullable: true })
  replyTo: string | null;

  /** Outcome of the last send through this server (lib/mail.ts). Never holds credentials. */
  @Column({ type: 'timestamp', name: 'last_send_at', nullable: true })
  lastSendAt: Date | null;

  @Column({ type: 'boolean', name: 'last_send_ok', nullable: true })
  lastSendOk: boolean | null;

  @Column({ type: 'varchar', length: 500, name: 'last_send_error', nullable: true })
  lastSendError: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
