import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Settings -> Email reads the smtp_configs row with is_default = true. Older releases often
 * saved the only server with is_default = false (the old form defaulted it off and had no
 * set-default action), so an upgraded install showed e-mail as not configured. When no row is
 * marked default, mark the most recently updated one. Data only; does nothing when a default
 * row already exists or the table is empty.
 */
export class PromoteDefaultSmtp1799000000810 implements MigrationInterface {
  name = 'PromoteDefaultSmtp1799000000810';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`UPDATE "smtp_configs" SET "is_default" = true
      WHERE "id" = (
        SELECT "id" FROM "smtp_configs" ORDER BY "updated_at" DESC NULLS LAST, "created_at" DESC NULLS LAST LIMIT 1
      )
      AND NOT EXISTS (SELECT 1 FROM "smtp_configs" WHERE "is_default" = true)`);
  }

  async down(): Promise<void> {
    // Data only: which row was promoted is not recorded, and un-marking it would turn e-mail off.
  }
}
