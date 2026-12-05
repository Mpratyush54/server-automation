import { MigrationInterface, QueryRunner } from 'typeorm';
import { idempotentStatements } from '../lib/baseline-sql';

/**
 * Per-environment secrets written by deploys (lib/env-secrets.ts):
 *  - `sdk_credentials.environment_id` / `managed`: the platform-minted SDK token of one
 *    environment, kept in that namespace's `cairn-sdk` Secret and refused for other environments;
 *  - `project_registry_credentials`: one encrypted image pull credential per project, written as
 *    the `cairn-registry` dockerconfigjson Secret into every environment namespace.
 * Additive and idempotent. No foreign keys (matches the other Phase 4+ tables).
 */
export class EnvironmentSecrets1799000000620 implements MigrationInterface {
  name = 'EnvironmentSecrets1799000000620';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "sdk_credentials" ADD COLUMN IF NOT EXISTS "environment_id" uuid`);
    await queryRunner.query(`ALTER TABLE "sdk_credentials" ADD COLUMN IF NOT EXISTS "managed" boolean NOT NULL DEFAULT false`);
    for (const sql of idempotentStatements(UP)) {
      await queryRunner.query(sql);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "project_registry_credentials_project"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "project_registry_credentials"`);
    await queryRunner.query(`ALTER TABLE "sdk_credentials" DROP COLUMN IF EXISTS "managed"`);
    await queryRunner.query(`ALTER TABLE "sdk_credentials" DROP COLUMN IF EXISTS "environment_id"`);
  }
}

const UP: string[] = [
  `CREATE TABLE "project_registry_credentials" (
          "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
          "project_id" uuid NOT NULL,
          "registry_host" character varying(255) NOT NULL,
          "username" character varying(255) NOT NULL,
          "token_enc" text NOT NULL,
          "updated_by" uuid,
          "created_at" TIMESTAMP NOT NULL DEFAULT now(),
          "updated_at" TIMESTAMP NOT NULL DEFAULT now(),
          CONSTRAINT "PK_project_registry_credentials" PRIMARY KEY ("id")
      )`,
  `CREATE UNIQUE INDEX "project_registry_credentials_project" ON "project_registry_credentials" ("project_id")`,
];
