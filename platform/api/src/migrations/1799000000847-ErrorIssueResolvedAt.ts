import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * error_issues.resolved_at: when an issue was last marked resolved. An event that
 * arrives after it, with no release ("unknown") or the release it was resolved in,
 * reopens the issue as a regression. Issues resolved before this column existed
 * keep NULL and reopen only on a newer release, as before. Additive and idempotent.
 */
export class ErrorIssueResolvedAt1799000000847 implements MigrationInterface {
  name = 'ErrorIssueResolvedAt1799000000847';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "error_issues" ADD COLUMN IF NOT EXISTS "resolved_at" TIMESTAMP WITH TIME ZONE`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "error_issues" DROP COLUMN IF EXISTS "resolved_at"`);
  }
}
