import { MigrationInterface, QueryRunner } from 'typeorm';

/** Container CPU/memory requests and limits per environment (lib/app-resources.ts). Additive, idempotent. */
export class EnvironmentResources1799000000700 implements MigrationInterface {
  name = 'EnvironmentResources1799000000700';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "environments" ADD COLUMN IF NOT EXISTS "resources" jsonb`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "environments" DROP COLUMN IF EXISTS "resources"`);
  }
}
