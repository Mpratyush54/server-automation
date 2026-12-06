import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * What the browser SDKs last reported about their own configuration, one row per project:
 * heatmaps configured (and when a visitor's consent was last granted / still pending) and the
 * session replay sample rates. Lets the portal explain an empty Heatmaps or Replays panel
 * ("consent not given yet", "recording 10% of sessions") instead of guessing. No visitor,
 * session or page data. Project delete cascades. Idempotent.
 */
export class BrowserSdkStatus1799000000745 implements MigrationInterface {
  name = 'BrowserSdkStatus1799000000745';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE IF NOT EXISTS browser_sdk_status (
      project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      heatmaps_reported_at timestamptz,
      heatmaps_granted_at timestamptz,
      heatmaps_pending_at timestamptz,
      replay_sample_rate real,
      replay_on_error_rate real,
      replay_reported_at timestamptz)`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query('DROP TABLE IF EXISTS browser_sdk_status');
  }
}
