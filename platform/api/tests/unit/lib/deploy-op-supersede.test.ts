jest.mock('../../../src/config/database', () => ({ getDb: jest.fn() }));
jest.mock('../../../src/lib/k8s', () => ({}));
jest.mock('@kubernetes/client-node', () => ({ KubeConfig: class {}, CoreV1Api: class {}, AppsV1Api: class {}, CustomObjectsApi: class {}, BatchV1Api: class {} }));

import { FindOperator } from 'typeorm';
import { newerDeploymentWhere } from '../../../src/lib/deploy-op';

it('a resumed deployment is not superseded by itself', () => {
  const createdAt = new Date('2026-11-15T02:50:00.123Z');
  const where = newerDeploymentWhere({ id: 'd1', environmentId: 'e1', createdAt });
  expect(where.environmentId).toBe('e1');
  expect(where.createdAt).toBeInstanceOf(FindOperator);
  expect((where.createdAt as FindOperator<Date>).type).toBe('moreThan');
  // created_at has microsecond precision in PostgreSQL, so the row itself must be excluded by id.
  expect((where.id as unknown as FindOperator<string>).type).toBe('not');
  expect((where.id as unknown as FindOperator<string>).value).toBe('d1');
});

it('fails a rollout only after the same fatal pod problem is seen on consecutive polls', async () => {
  const { workloadProblemTracker, WorkloadProblemError } = await import('../../../src/lib/deploy-op');
  const diagnose: any = jest.fn();
  const tracker = workloadProblemTracker(3, diagnose as any);
  diagnose.mockResolvedValueOnce('pull failed').mockResolvedValueOnce(null).mockResolvedValueOnce('pull failed').mockResolvedValueOnce('pull failed');
  for (let i = 0; i < 4; i++) await tracker.check('ns', 'web');
  diagnose.mockResolvedValueOnce('pull failed');
  await expect(tracker.check('ns', 'web')).rejects.toBeInstanceOf(WorkloadProblemError);
  expect(diagnose).toHaveBeenCalledWith('ns', 'web');
});

describe('the Service an Argo CD app is routed to', () => {
  const svc = (name: string, extra: any = {}) => ({ metadata: { name, ...(extra.labels ? { labels: extra.labels } : {}) }, spec: { ports: extra.ports || [{ port: 80 }] } });
  let mod: typeof import('../../../src/lib/deploy-op');
  beforeAll(async () => { mod = await import('../../../src/lib/deploy-op'); });

  it('never falls back to a made-up Service name', () => {
    const expected = mod.appServiceNames('Shop', 'shop-production-abc');
    expect(mod.selectAppService([], expected)).toBeNull();
    // Several Services and none matches: no guess either.
    expect(mod.selectAppService([svc('db'), svc('worker')], expected)).toBeNull();
  });

  it('prefers the labelled Service, then the expected names, then the only Service', () => {
    const expected = mod.appServiceNames('Shop', 'shop-production-abc');
    expect(expected).toEqual(['Shop', 'shop', 'shop-production-abc', 'sdk-demo']);
    expect(mod.selectAppService([svc('shop'), svc('web', { labels: { 'platform.io/ingress': 'true' } })], expected)?.name).toBe('web');
    expect(mod.selectAppService([svc('worker'), svc('shop')], expected)?.name).toBe('shop');
    expect(mod.selectAppService([svc('frontend')], expected)?.name).toBe('frontend');
  });

  it('routes to the Service port named http, else its first port', () => {
    expect(mod.selectAppService([svc('shop', { ports: [{ name: 'metrics', port: 9090 }, { name: 'http', port: 3000 }] })], ['shop'])).toEqual({ name: 'shop', port: 3000 });
    expect(mod.selectAppService([svc('shop', { ports: [{ port: 4200 }] })], ['shop'])).toEqual({ name: 'shop', port: 4200 });
  });

  it('says which Service names and label it expected', () => {
    const message = mod.missingServiceMessage('shop-ns', 'k8s', ['shop', 'sdk-demo'], [{ metadata: { name: 'db' } }]);
    expect(message).toContain('shop-ns');
    expect(message).toContain('found 1 Services (db) but none matches');
    expect(message).toContain('"shop" or "sdk-demo"');
    expect(message).toContain('platform.io/ingress: "true"');
    expect(mod.missingServiceMessage('ns', 'k8s', ['a'], [])).toContain('found no Service');
    expect(mod.missingServiceMessage('ns', 'k8s', ['a'], [], 'forbidden')).toContain('could not be listed (forbidden)');
  });
});
