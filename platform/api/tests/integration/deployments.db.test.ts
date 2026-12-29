/**
 * Deployment history against a real Postgres: which release a rollback returns to, which
 * deployment counts as current, and what a restart acts on. The routes run for real (Express +
 * TypeORM + the migrated schema); only auth, locks, background operations and Kubernetes are
 * stubbed, so the queries are the thing under test.
 *
 * Skipped unless MIGRATION_TEST_PG_HOST is set (CI's api-migrations workflow sets it):
 *   MIGRATION_TEST_PG_HOST=127.0.0.1 MIGRATION_TEST_PG_USER=postgres MIGRATION_TEST_PG_PASSWORD=postgres \
 *   npx jest tests/integration/deployments.db.test.ts
 */
jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: class { loadFromDefault() {} makeApiClient() { return {}; } },
  CustomObjectsApi: class {},
}));

jest.mock('../../src/lib/k8s', () => ({
  previewNamespace: (projectId: string) => `preview-${projectId}`,
  previewResourceName: () => 'preview',
  operateProjectWorkloads: jest.fn().mockResolvedValue(undefined),
  terminateK8sPreview: jest.fn().mockResolvedValue(true),
}));

// Signed-in platform admin; role checks pass. The project access check still runs for real.
jest.mock('../../src/middleware/auth', () => {
  const actual = jest.requireActual('../../src/middleware/auth');
  return {
    ...actual,
    expressAuthenticate: (req: any, _res: any, next: any) => {
      req.user = { id: '00000000-0000-4000-8000-0000000000ad', email: 'admin@example.test', name: 'admin', role: 'admin' };
      next();
    },
    expressRequireRole: () => (_req: any, _res: any, next: any) => next(),
    logAudit: jest.fn().mockResolvedValue(undefined),
  };
});

jest.mock('../../src/middleware/idempotency', () => ({
  idempotency: () => (_req: any, _res: any, next: any) => next(),
}));

jest.mock('../../src/lib/locks', () => {
  const actual = jest.requireActual('../../src/lib/locks');
  return {
    ...actual,
    acquireLock: jest.fn(async (key: string, opts: { holder: string }) => ({
      key, holder: opts.holder, token: 't', fence: 'f', backend: 'memory', lost: false,
      extend: async () => true, release: async () => undefined,
    })),
  };
});

// The deploy itself runs in the background; here only the history rows matter.
jest.mock('../../src/lib/operations', () => {
  const actual = jest.requireActual('../../src/lib/operations');
  return {
    ...actual,
    createOperation: jest.fn().mockResolvedValue(undefined),
    runOperation: jest.fn().mockResolvedValue({ status: 'succeeded' }),
  };
});

import { createHash, randomUUID } from 'crypto';
import express from 'express';
import request from 'supertest';
import { DataSource } from 'typeorm';
import * as database from '../../src/config/database';
import { AppDataSource, MIGRATIONS_TABLE, migrationsGlob } from '../../src/config/database';
import { runPendingMigrations } from '../../src/lib/migrations';
import deploymentRoutes from '../../src/routes/deployments';
import { operateProjectWorkloads } from '../../src/lib/k8s';

const host = process.env.MIGRATION_TEST_PG_HOST;
const conn = {
  host,
  port: parseInt(process.env.MIGRATION_TEST_PG_PORT || '5432', 10),
  username: process.env.MIGRATION_TEST_PG_USER || 'postgres',
  password: process.env.MIGRATION_TEST_PG_PASSWORD || 'postgres',
};
const d = host ? describe : describe.skip;
jest.setTimeout(120_000);

const HOUR = 3_600_000;
const base = Date.now() - 30 * 24 * HOUR;
const at = (n: number) => new Date(base + n * HOUR);
/** A release is an image and its commit; the same image always has the same commit here. */
const commitOf = (image: string) => createHash('sha1').update(image).digest('hex');

type Seed = {
  env: string;
  status: string;
  image: string;
  created: number;
  /** Hours after `base`; null leaves deployed_at empty (legacy rows). */
  deployed?: number | null;
  metadata?: Record<string, unknown> | null;
};

d('deployment history against Postgres', () => {
  let admin: DataSource;
  let ds: DataSource;
  const dbName = `deploy_hist_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let app: express.Express;
  let projectId: string;
  let prod: string;
  let staging: string;

  async function seed(row: Seed): Promise<string> {
    const deployed = row.deployed === undefined ? row.created : row.deployed;
    const [{ id }] = await ds.query(
      `INSERT INTO deployments (project_id, environment_id, version, branch, commit_sha, image_tag, status, deployed_at, created_at, metadata)
       VALUES ($1, $2, $3, 'main', $4, $5, $6, $7, $8, $9) RETURNING id`,
      [projectId, row.env, `v${row.created}`, commitOf(row.image), row.image, row.status,
        deployed === null ? null : at(deployed), at(row.created), row.metadata ? JSON.stringify(row.metadata) : null],
    );
    return id;
  }

  async function row(id: string): Promise<{ status: string; metadata: Record<string, any> | null; image_tag: string }> {
    const [r] = await ds.query('SELECT status, metadata, image_tag FROM deployments WHERE id = $1', [id]);
    return r;
  }

  const rollback = (deploymentId: string) =>
    request(app).post('/api/rollback').send({ deploymentId, reason: 'release broke checkout' });

  beforeAll(async () => {
    admin = await new DataSource({ type: 'postgres', ...conn, database: 'postgres' }).initialize();
    await admin.query(`CREATE DATABASE "${dbName}"`);
    ds = await new DataSource({
      type: 'postgres', ...conn, database: dbName,
      entities: AppDataSource.options.entities,
      migrations: [migrationsGlob()],
      migrationsTableName: MIGRATIONS_TABLE,
      synchronize: false, logging: false,
    }).initialize();
    await runPendingMigrations(ds);
    jest.spyOn(database, 'getDb').mockResolvedValue(ds);

    [{ id: projectId }] = await ds.query(`INSERT INTO projects (name, stack) VALUES ('history-app', 'nodejs') RETURNING id`);
    [{ id: prod }] = await ds.query(
      `INSERT INTO environments (name, namespace, domain, project_id) VALUES ('production', 'history-app-production', 'app.example.test', $1) RETURNING id`, [projectId]);
    [{ id: staging }] = await ds.query(
      `INSERT INTO environments (name, namespace, domain, project_id) VALUES ('staging', 'history-app-staging', 'staging.example.test', $1) RETURNING id`, [projectId]);

    app = express();
    app.use(express.json());
    app.use('/api', deploymentRoutes);
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    await ds.query('DELETE FROM deployments');
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    if (ds?.isInitialized) await ds.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => undefined);
      await admin.destroy();
    }
  });

  describe('rollback', () => {
    it('returns to the previous successful release of the same environment', async () => {
      const first = await seed({ env: prod, status: 'deployed', image: 'app:1', created: 1 });
      const current = await seed({ env: prod, status: 'deployed', image: 'app:2', created: 2 });
      await seed({ env: staging, status: 'deployed', image: 'app:9', created: 3 });

      const res = await rollback(current);
      expect(res.status).toBe(201);
      expect(res.body.newDeployment).toMatchObject({ imageTag: 'app:1', environmentId: prod, status: 'pending' });
      expect(res.body.newDeployment.metadata).toMatchObject({ rollbackFrom: current, rollbackTarget: first });
      const created = await row(res.body.newDeployment.id);
      expect(created).toMatchObject({ status: 'pending', image_tag: 'app:1' });
    });

    it('refuses to roll back a deployment that is not the current release', async () => {
      const first = await seed({ env: prod, status: 'deployed', image: 'app:1', created: 1 });
      await seed({ env: prod, status: 'deployed', image: 'app:2', created: 2 });

      const res = await rollback(first);
      expect(res.status).toBe(409);
    });

    // enabled by #324: master still picks rolled-back rows and the running image as the target.
    it.skip('skips releases that were rolled back and releases with the running image', async () => {
      const target = await seed({ env: prod, status: 'deployed', image: 'app:1', created: 1 });
      await seed({ env: prod, status: 'failed', image: 'app:bad', created: 2, deployed: null });
      await seed({ env: prod, status: 'deployed', image: 'app:5', created: 3 }); // same release as current
      await seed({ env: prod, status: 'rolled_back', image: 'app:4', created: 4 });
      const current = await seed({ env: prod, status: 'deployed', image: 'app:5', created: 5 });
      await seed({ env: staging, status: 'deployed', image: 'app:8', created: 6 }); // other environment

      const res = await rollback(current);
      expect(res.status).toBe(201);
      expect(res.body.newDeployment.imageTag).toBe('app:1');
      expect(res.body.newDeployment.metadata.rollbackTarget).toBe(target);
    });

    // enabled by #324: master orders deployed_at DESC with NULLS FIRST, so a legacy row with no
    // deploy time hides the real current release.
    it.skip('treats a successful row without a deploy time as older than any dated one', async () => {
      const previous = await seed({ env: prod, status: 'deployed', image: 'app:1', created: 1 });
      const current = await seed({ env: prod, status: 'deployed', image: 'app:2', created: 2 });
      await seed({ env: prod, status: 'deployed', image: 'app:3', created: 3, deployed: null });

      const res = await rollback(current);
      expect(res.status).toBe(201);
      expect(res.body.newDeployment.metadata.rollbackTarget).toBe(previous);
    });
  });

  describe('restart', () => {
    it('restarts the environment workloads and records the restart on the current release', async () => {
      await seed({ env: prod, status: 'deployed', image: 'app:1', created: 1 });
      const current = await seed({ env: prod, status: 'deployed', image: 'app:2', created: 2 });

      const res = await request(app).post(`/api/deployments/${current}/restart`).send({});
      expect(res.status).toBe(200);
      expect(operateProjectWorkloads).toHaveBeenCalledWith('history-app-production', 'history-app-production', 'restart', undefined);
      const after = await row(current);
      expect(after.status).toBe('deployed');
      expect(after.metadata?.lastRestartAt).toEqual(expect.any(String));
    });

    // enabled by #324: master restarts (and marks "deployed") whichever row was clicked.
    it.skip('acts on the current release when an older row is clicked, and changes no status', async () => {
      const old = await seed({ env: prod, status: 'rolled_back', image: 'app:1', created: 1 });
      const current = await seed({ env: prod, status: 'deployed', image: 'app:2', created: 2 });
      const otherEnv = await seed({ env: staging, status: 'deployed', image: 'app:9', created: 3 });

      const res = await request(app).post(`/api/deployments/${old}/restart`).send({});
      expect(res.status).toBe(200);
      expect(res.body.deployment.id).toBe(current);
      expect(await row(old)).toMatchObject({ status: 'rolled_back' });
      expect((await row(old)).metadata?.lastRestartAt).toBeUndefined();
      expect((await row(current)).metadata?.lastRestartAt).toEqual(expect.any(String));
      expect((await row(otherEnv)).metadata?.lastRestartAt).toBeUndefined();
    });
  });

  it('lists only this project, newest first', async () => {
    const a = await seed({ env: prod, status: 'deployed', image: 'app:1', created: 1 });
    const b = await seed({ env: staging, status: 'failed', image: 'app:2', created: 2, deployed: null, metadata: { error: 'build failed' } });
    const [{ id: otherProject }] = await ds.query(`INSERT INTO projects (name, stack) VALUES ($1, 'nodejs') RETURNING id`, [`other-${randomUUID().slice(0, 8)}`]);
    await ds.query(
      `INSERT INTO deployments (project_id, version, branch, commit_sha, image_tag, status) VALUES ($1, 'v1', 'main', $2, 'x:1', 'deployed')`,
      [otherProject, commitOf('x:1')]);

    const res = await request(app).get(`/api/deployments/${projectId}`);
    expect(res.status).toBe(200);
    expect(res.body.map((r: any) => r.id)).toEqual([b, a]);
  });
});
