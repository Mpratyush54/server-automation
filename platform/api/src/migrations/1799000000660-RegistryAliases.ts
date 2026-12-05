import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `project_registry_credentials.extra_secret_names`: extra Secret names the project's registry
 * pull credential is also written under (lib/env-secrets.ts), for manifests that name their own
 * imagePullSecrets. Additive and idempotent.
 */
export class RegistryAliases1799000000660 implements MigrationInterface {
  name = 'RegistryAliases1799000000660';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "project_registry_credentials" ADD COLUMN IF NOT EXISTS "extra_secret_names" jsonb`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "project_registry_credentials" DROP COLUMN IF EXISTS "extra_secret_names"`);
  }
}
