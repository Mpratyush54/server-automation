import { Entity, PrimaryColumn, Column, UpdateDateColumn } from 'typeorm';

/**
 * Per-user e-mail notification choices (lib/notification-prefs.ts). One row per user who
 * changed a default; users without a row get the defaults.
 */
@Entity('user_notification_prefs')
export class UserNotificationPrefs {
  @PrimaryColumn({ type: 'uuid', name: 'user_id' })
  userId: string;

  @Column({ type: 'jsonb', nullable: true })
  prefs: Record<string, boolean> | null;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
