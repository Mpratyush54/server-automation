import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Branch previews from Git webhooks stored their address without a scheme
 * ("preview-....preview.example.com"), so the portal treated it as a relative path. Adds
 * https:// to those rows. Idempotent: rows that already have a scheme are left alone.
 */
export class PreviewUrlScheme1799000000860 implements MigrationInterface {
  name = 'PreviewUrlScheme1799000000860';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE "deployments" SET "preview_url" = 'https://' || "preview_url" WHERE "preview_url" IS NOT NULL AND "preview_url" <> '' AND "preview_url" !~* '^https?://'`,
    );
  }

  public async down(): Promise<void> {
    // Keeping the scheme is correct for every version.
  }
}
