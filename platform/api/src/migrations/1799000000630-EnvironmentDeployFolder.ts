import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Per-environment deploy folder (lib/deploy-folder.ts): the Git path the environment's Argo CD
 * Application reads manifests from. Null keeps the path the Application already has.
 * Additive and idempotent.
 */
export class EnvironmentDeployFolder1799000000630 implements MigrationInterface {
  name = 'EnvironmentDeployFolder1799000000630';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "environments" ADD COLUMN IF NOT EXISTS "deploy_folder" character varying(255)`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "environments" DROP COLUMN IF EXISTS "deploy_folder"`);
  }
}
