jest.mock('../../../src/config/database', () => ({ getDb: jest.fn() }));
jest.mock('../../../src/lib/k8s', () => ({ terminateK8sPreview: jest.fn(async () => true) }));
jest.mock('../../../src/lib/scheduler', () => ({ registerLeaderJob: jest.fn() }));
import { getDb } from '../../../src/config/database';
import { terminateK8sPreview } from '../../../src/lib/k8s';
import { runDecayCheck, staleDeploymentWhere } from '../../../src/lib/preview-decay';

it('selects webhook previews (no environment) by their resource name', () => {
  expect(staleDeploymentWhere([])).toEqual({ sql: `d.metadata ->> 'previewResourceName' IS NOT NULL`, params: {} });
  expect(staleDeploymentWhere(['env-1'])).toEqual({
    sql: `(d.metadata ->> 'previewResourceName' IS NOT NULL OR d.environment_id IN (:...envIds))`,
    params: { envIds: ['env-1'] },
  });
});

function queryBuilder(rows: any[], raw: any[] = []) {
  const qb: any = { calls: [] as any[] };
  for (const m of ['where', 'andWhere', 'select']) qb[m] = jest.fn((...a: any[]) => { qb.calls.push([m, ...a]); return qb; });
  qb.getMany = jest.fn(async () => rows);
  qb.getRawMany = jest.fn(async () => raw);
  return qb;
}

it('expires a stale webhook preview even when no preview environment exists', async () => {
  const stale = { id: 'd1', branch: 'feature/x', projectId: 'p', environmentId: null, status: 'deployed', metadata: { previewResourceName: 'preview-a-b' } };
  const save = jest.fn();
  const stalesQb = queryBuilder([stale]);
  const freshQb = queryBuilder([], []);
  const createQueryBuilder = jest.fn().mockReturnValueOnce(stalesQb).mockReturnValueOnce(freshQb);
  (getDb as jest.Mock).mockResolvedValue({ getRepository: (e: any) => (e.name === 'Environment' ? { find: async () => [] } : { createQueryBuilder, save }) });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  await runDecayCheck();
  expect(stalesQb.where).toHaveBeenCalledWith(`d.metadata ->> 'previewResourceName' IS NOT NULL`, {});
  expect(terminateK8sPreview).toHaveBeenCalledWith('feature/x', 'p', 'preview-a-b', undefined);
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ id: 'd1', status: 'expired' }));
});

it('keeps the workload of a preview that got a newer commit within the TTL', async () => {
  (terminateK8sPreview as jest.Mock).mockClear();
  const stale = { id: 'd1', branch: 'feature/x', projectId: 'p', status: 'deployed', metadata: { previewResourceName: 'preview-a-b' } };
  const save = jest.fn();
  const createQueryBuilder = jest.fn().mockReturnValueOnce(queryBuilder([stale])).mockReturnValueOnce(queryBuilder([], [{ name: 'preview-a-b' }]));
  (getDb as jest.Mock).mockResolvedValue({ getRepository: (e: any) => (e.name === 'Environment' ? { find: async () => [] } : { createQueryBuilder, save }) });
  await runDecayCheck();
  expect(terminateK8sPreview).not.toHaveBeenCalled();
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ id: 'd1', status: 'superseded' }));
});
