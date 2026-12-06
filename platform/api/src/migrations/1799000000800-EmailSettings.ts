import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * E-mail settings (docs/operations/email.md): TLS mode, reply-to and last-send status on
 * smtp_configs, and per-user notification preferences. Additive and idempotent.
 */
export class EmailSettings1799000000800 implements MigrationInterface {
  name = 'EmailSettings1799000000800';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "smtp_configs" ADD COLUMN IF NOT EXISTS "tls_mode" character varying(16)`);
    await queryRunner.query(`ALTER TABLE "smtp_configs" ADD COLUMN IF NOT EXISTS "reply_to" character varying(255)`);
    await queryRunner.query(`ALTER TABLE "smtp_configs" ADD COLUMN IF NOT EXISTS "last_send_at" TIMESTAMP`);
    await queryRunner.query(`ALTER TABLE "smtp_configs" ADD COLUMN IF NOT EXISTS "last_send_ok" boolean`);
    await queryRunner.query(`ALTER TABLE "smtp_configs" ADD COLUMN IF NOT EXISTS "last_send_error" character varying(500)`);
    await queryRunner.query(`CREATE TABLE IF NOT EXISTS "user_notification_prefs" (
          "user_id" uuid NOT NULL,
          "prefs" jsonb,
          "updated_at" TIMESTAMP NOT NULL DEFAULT now(),
          CONSTRAINT "PK_user_notification_prefs" PRIMARY KEY ("user_id")
      )`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "user_notification_prefs"`);
    for (const c of ['last_send_error', 'last_send_ok', 'last_send_at', 'reply_to', 'tls_mode']) {
      await queryRunner.query(`ALTER TABLE "smtp_configs" DROP COLUMN IF EXISTS "${c}"`);
    }
  }
}
