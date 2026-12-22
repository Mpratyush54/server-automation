import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Per-environment custom domain (lib/environment-domain.ts). When set, the environment is served
 * at this host (Ingress, TLS certificate, host-conflict checks) and a project domain change no
 * longer moves it. Null keeps <namespace>.<project domain>. Additive and idempotent.
 */
export class EnvironmentCustomDomain1799000000790 implements MigrationInterface {
  name = 'EnvironmentCustomDomain1799000000790';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "environments" ADD COLUMN IF NOT EXISTS "custom_domain" character varying(200)`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "environments" DROP COLUMN IF EXISTS "custom_domain"`);
  }
}
