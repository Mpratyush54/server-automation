import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Deployment status "superseded": an older successful release that a newer deployment of the
 * same environment replaced, so the history shows one current release. Additive (a new enum
 * value) and idempotent; existing rows are not changed. The value stays on downgrade, since
 * PostgreSQL cannot drop an enum value.
 */
export class DeploymentSuperseded1799000000850 implements MigrationInterface {
  name = 'DeploymentSuperseded1799000000850';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."deployments_status_enum" ADD VALUE IF NOT EXISTS 'superseded'`);
  }

  public async down(): Promise<void> {
    // PostgreSQL cannot remove an enum value; older versions ignore it.
  }
}
