import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Typed agent actions (routes/agent-actions.ts): deploy, rollback, environment variables, deploy
 * folder and autoscaling requested by an AI agent use the same approval table as guarded
 * commands. Additive and idempotent; existing rows become `kind = 'command'`.
 */
export class AgentTypedActions1799000000720 implements MigrationInterface {
  name = 'AgentTypedActions1799000000720';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "agent_command_approvals" ADD COLUMN IF NOT EXISTS "kind" character varying(32) NOT NULL DEFAULT 'command'`);
    await queryRunner.query(`ALTER TABLE "agent_command_approvals" ADD COLUMN IF NOT EXISTS "action_type" character varying(64)`);
    await queryRunner.query(`ALTER TABLE "agent_command_approvals" ADD COLUMN IF NOT EXISTS "action_params" jsonb`);
    await queryRunner.query(`ALTER TABLE "agent_command_approvals" ADD COLUMN IF NOT EXISTS "action_value_enc" text`);
    await queryRunner.query(`ALTER TABLE "agent_command_approvals" ADD COLUMN IF NOT EXISTS "project_id" uuid`);
    await queryRunner.query(`ALTER TABLE "agent_command_approvals" ADD COLUMN IF NOT EXISTS "on_behalf_of_user_id" uuid`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const col of ['on_behalf_of_user_id', 'project_id', 'action_value_enc', 'action_params', 'action_type', 'kind']) {
      await queryRunner.query(`ALTER TABLE "agent_command_approvals" DROP COLUMN IF EXISTS "${col}"`);
    }
  }
}
