/**
 * Argo CD's own syncs (auto-sync after a push, webhooks, polling) appear in deploy history with
 * their revision, result and message, exactly once.
 */
jest.mock('@kubernetes/client-node', () => ({ KubeConfig: class {}, CustomObjectsApi: class {} }));
jest.mock('../../../src/config/database', () => ({ getDb: jest.fn() }));

import {
  ARGO_SYNC_SOURCE, argoSyncKey, deploymentFromSync, isCairnDeploySync, ownedByCairnDeploy, recordArgoSyncs, SyncHistoryStore, syncChangedImages, syncEventsFromApp,
} from '../../../src/lib/argocd-sync-history';

const NOW = Date.parse('2026-12-01T12:00:00Z');
const app = (status: any, name = 'shop-dev') => ({
  metadata: { name, labels: { 'app.kubernetes.io/managed-by': 'platform' } },
  spec: { source: { path: 'k8s-preview', targetRevision: 'develop' } },
  status,
});
const failedOp = {
  phase: 'Failed',
  message: 'one or more objects failed to apply',
  startedAt: '2026-12-01T11:50:00Z',
  finishedAt: '2026-12-01T11:50:20Z',
  operation: { initiatedBy: { automated: true } },
  syncResult: { revision: 'b'.repeat(40), resources: [{ kind: 'Ingress', namespace: 'shop-dev', name: 'web', status: 'SyncFailed', message: 'host already defined' }] },
};
const history = [
  { id: 1, revision: 'a'.repeat(40), deployStartedAt: '2026-12-01T11:40:00Z', deployedAt: '2026-12-01T11:40:30Z', source: { path: 'k8s-preview' } },
];

function memoryStore(apps: any[], deploys: Array<{ createdAt: Date; status: string }> = []) {
  const rows: any[] = [];
  const store: SyncHistoryStore = {
    listApps: async () => apps,
    environmentsByNamespace: async (namespaces) => namespaces.includes('shop-dev') ? [{ id: 'env-dev', projectId: 'shop', namespace: 'shop-dev' }] : [],
    recordedKeys: async (_env, keys) => new Set(rows.map((r) => r.metadata.argoSyncKey).filter((k) => keys.includes(k))),
    cairnDeploys: async () => deploys,
    insert: async (row) => { rows.push(row); },
  };
  return { store, rows };
}

it('reads the latest operation and the history entries, keyed by start time', () => {
  const events = syncEventsFromApp(app({ operationState: failedOp, history }));
  expect(events.map((e) => [e.key, e.phase, e.automated])).toEqual([
    [argoSyncKey('shop-dev', '2026-12-01T11:50:00Z'), 'Failed', true],
    [argoSyncKey('shop-dev', '2026-12-01T11:40:00Z'), 'Succeeded', null],
  ]);
  expect(events[0].reasons).toEqual(['Argo CD: one or more objects failed to apply', 'Ingress shop-dev/web: host already defined']);
  // A history entry of the same operation is not a second sync.
  const same = syncEventsFromApp(app({ operationState: { ...failedOp, phase: 'Succeeded' }, history: [{ ...history[0], deployStartedAt: failedOp.startedAt }] }));
  expect(same).toHaveLength(1);
  // Running operations are recorded once they finish.
  expect(syncEventsFromApp(app({ operationState: { ...failedOp, phase: 'Running' } }))).toEqual([]);
});

it('leaves syncs a Cairn deploy started to that deploy', () => {
  expect(isCairnDeploySync({ automated: false, initiatedBy: 'platform-ui' })).toBe(true);
  expect(isCairnDeploySync({ automated: true, initiatedBy: null })).toBe(false);
  expect(isCairnDeploySync({ automated: null, initiatedBy: 'user-1' })).toBe(false);
  const created = new Date('2026-12-01T11:00:00Z');
  expect(ownedByCairnDeploy(new Date('2026-12-01T11:02:00Z'), [{ createdAt: created, status: 'deployed' }])).toBe(true);
  expect(ownedByCairnDeploy(new Date('2026-12-01T11:30:00Z'), [{ createdAt: created, status: 'deployed' }])).toBe(false);
  expect(ownedByCairnDeploy(new Date('2026-12-01T11:30:00Z'), [{ createdAt: created, status: 'deploying' }])).toBe(true);
});

it('builds a history row with the revision, result and Argo CD reason', () => {
  const [failed] = syncEventsFromApp(app({ operationState: failedOp }));
  const row = deploymentFromSync(failed, { id: 'env-dev', projectId: 'shop' });
  expect(row).toEqual(expect.objectContaining({
    environmentId: 'env-dev', projectId: 'shop', status: 'failed', commitSha: 'b'.repeat(40), version: 'bbbbbbb', branch: 'develop',
  }));
  expect(row.metadata).toEqual(expect.objectContaining({
    source: ARGO_SYNC_SOURCE, automated: true, gitPath: 'k8s-preview', failureSummary: 'Argo CD sync failed',
    error: 'Argo CD sync failed: Argo CD: one or more objects failed to apply; Ingress shop-dev/web: host already defined',
  }));
  expect(row.deployedAt).toEqual(new Date('2026-12-01T11:50:20Z'));
});

it('records each Argo CD sync once, even across repeated passes', async () => {
  const { store, rows } = memoryStore([app({ operationState: failedOp, history })]);
  expect(await recordArgoSyncs(store, NOW)).toBe(2);
  expect(await recordArgoSyncs(store, NOW)).toBe(0);
  expect(rows.map((r) => [r.status, r.metadata.syncStartedAt])).toEqual([
    ['deployed', '2026-12-01T11:40:00Z'],
    ['failed', '2026-12-01T11:50:00Z'],
  ]);
});

it('skips syncs a Cairn deploy owns or claimed, old syncs and unknown Applications', async () => {
  const cairnOp = { ...failedOp, phase: 'Succeeded', operation: { initiatedBy: { username: 'platform-ui' } } };
  const old = [{ revision: 'c'.repeat(40), deployStartedAt: '2026-11-20T10:00:00Z', deployedAt: '2026-11-20T10:00:10Z' }];
  const { store, rows } = memoryStore(
    [app({ operationState: cairnOp, history: [...history, ...old] }), app({ operationState: failedOp }, 'someone-else')],
    [{ createdAt: new Date('2026-12-01T11:39:30Z'), status: 'deployed' }],
  );
  expect(await recordArgoSyncs(store, NOW)).toBe(0);
  expect(rows).toEqual([]);
});

it('marks an automated sync that changed the images as deployed by CI, with the images', async () => {
  const okOp = { ...failedOp, phase: 'Succeeded', message: null };
  const withImages = (images: string[]) => app({ operationState: okOp, summary: { images } });
  const [event] = syncEventsFromApp(withImages(['reg.example/shop:2', 'reg.example/shop:2']));
  expect(event.images).toEqual(['reg.example/shop:2']);
  const row = deploymentFromSync(event, { id: 'env-dev', projectId: 'shop' }, ['reg.example/shop:1']);
  expect(row.imageTag).toBe('reg.example/shop:2');
  expect(row.metadata).toEqual(expect.objectContaining({ trigger: 'ci', imageChanged: true, images: ['reg.example/shop:2'] }));
  // Same images: a plain auto-sync, not a CI image change.
  expect(deploymentFromSync(event, { id: 'env-dev', projectId: 'shop' }, ['reg.example/shop:2']).metadata).not.toHaveProperty('trigger');
  // Manual syncs and failed syncs are never labelled CI.
  expect(syncChangedImages({ automated: false, phase: 'Succeeded', images: ['x'] }, null)).toBe(false);
  expect(syncChangedImages({ automated: true, phase: 'Failed', images: ['x'] }, null)).toBe(false);

  const { store, rows } = memoryStore([withImages(['reg.example/shop:3'])]);
  store.lastImages = async () => ['reg.example/shop:2'];
  expect(await recordArgoSyncs(store, NOW)).toBe(1);
  expect(rows[0].metadata).toEqual(expect.objectContaining({ trigger: 'ci', images: ['reg.example/shop:3'] }));
});
