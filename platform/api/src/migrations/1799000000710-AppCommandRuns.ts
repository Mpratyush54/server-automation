import { MigrationInterface, QueryRunner } from 'typeorm';
import { idempotentStatements } from '../lib/baseline-sql';

/**
 * History of one-off commands run in an app's container (entities/AppCommandRun.ts).
 * Additive and idempotent. No foreign keys (matches the other Phase 4+ tables).
 */
export class AppCommandRuns1799000000710 implements MigrationInterface {
  name = 'AppCommandRuns1799000000710';

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const sql of idempotentStatements(UP)) {
      await queryRunner.query(sql);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "app_command_runs_status"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "app_command_runs_environment_created"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "app_command_runs"`);
  }
}

const UP: string[] = [
  `CREATE TABLE "app_command_runs" (
          "id" uuid NOT NULL,
          "project_id" uuid NOT NULL,
          "environment_id" uuid NOT NULL,
          "user_id" uuid,
          "user_email" character varying(255),
          "namespace" character varying(100) NOT NULL,
          "workload" character varying(253) NOT NULL,
          "container" character varying(63) NOT NULL,
          "image" text NOT NULL,
          "argv" jsonb NOT NULL,
          "shell" boolean NOT NULL DEFAULT false,
          "timeout_seconds" integer NOT NULL,
          "job_name" character varying(63) NOT NULL,
          "status" character varying(20) NOT NULL DEFAULT 'pending',
          "exit_code" integer,
          "reason" text,
          "logs" text NOT NULL DEFAULT '',
          "truncated" boolean NOT NULL DEFAULT false,
          "started_at" TIMESTAMP,
          "finished_at" TIMESTAMP,
          "created_at" TIMESTAMP NOT NULL DEFAULT now(),
          CONSTRAINT "PK_app_command_runs" PRIMARY KEY ("id")
      )`,
  `CREATE INDEX "app_command_runs_environment_created" ON "app_command_runs" ("environment_id", "created_at") `,
  `CREATE INDEX "app_command_runs_status" ON "app_command_runs" ("status") `,
];
