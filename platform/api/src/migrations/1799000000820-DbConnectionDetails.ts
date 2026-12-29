import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Databases Cairn provisions now get a db_connections row, so the project's Databases table lists
 * them. The row keeps the environment, name, host, port and database name, and the key of the
 * project secret that holds the password (never the password). Additive and idempotent.
 */
export class DbConnectionDetails1799000000820 implements MigrationInterface {
  name = 'DbConnectionDetails1799000000820';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "db_connections" ADD COLUMN IF NOT EXISTS "environment_id" uuid`);
    await queryRunner.query(`ALTER TABLE "db_connections" ADD COLUMN IF NOT EXISTS "name" character varying(120)`);
    await queryRunner.query(`ALTER TABLE "db_connections" ADD COLUMN IF NOT EXISTS "host" character varying(255)`);
    await queryRunner.query(`ALTER TABLE "db_connections" ADD COLUMN IF NOT EXISTS "port" integer`);
    await queryRunner.query(`ALTER TABLE "db_connections" ADD COLUMN IF NOT EXISTS "database_name" character varying(120)`);
    await queryRunner.query(`ALTER TABLE "db_connections" ADD COLUMN IF NOT EXISTS "secret_ref" character varying(120)`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const column of ['secret_ref', 'database_name', 'port', 'host', 'name', 'environment_id']) {
      await queryRunner.query(`ALTER TABLE "db_connections" DROP COLUMN IF EXISTS "${column}"`);
    }
  }
}
