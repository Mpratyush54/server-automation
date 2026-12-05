import {
  ResourceSettingsError, SOURCE_DEFAULT_RESOURCES, formatCpu, formatMemory, peakPods, validateContainerResources, validateResourcesFit,
} from '../../../src/lib/app-resources';

const valid = { requests: { cpu: '250m', memory: '256Mi' }, limits: { cpu: '1', memory: '1Gi' } };

describe('validateContainerResources', () => {
  it('accepts cores, millicores and binary memory units', () => {
    expect(validateContainerResources(valid)).toEqual(valid);
    expect(validateContainerResources({ requests: { cpu: '0.5', memory: '512Mi' }, limits: { cpu: 2, memory: '2Gi' } }).limits.cpu).toBe('2');
  });

  it.each([
    [{}, /requests/],
    [{ ...valid, extra: 1 }, /Unknown/],
    [{ requests: { cpu: '250m' }, limits: valid.limits }, /Memory request is required/],
    [{ requests: { cpu: 'lots', memory: '256Mi' }, limits: valid.limits }, /millicores/],
    [{ requests: { cpu: '250m', memory: '1 GB' }, limits: valid.limits }, /Mi or Gi/],
    [{ requests: { cpu: '2', memory: '256Mi' }, limits: { cpu: '1', memory: '1Gi' } }, /CPU request 2 is above its limit 1/],
    [{ requests: { cpu: '250m', memory: '1Mi' }, limits: valid.limits }, /between 4Mi and 256Gi/],
    [{ requests: { cpu: '250m', memory: '256Mi' }, limits: { cpu: '100', memory: '1Gi' } }, /between 1m and 64/],
  ])('rejects %j', (value, message) => {
    expect(() => validateContainerResources(value)).toThrow(message);
  });

  it('formats quantities for messages', () => {
    expect(formatCpu(0.5)).toBe('500m');
    expect(formatCpu(2)).toBe('2');
    expect(formatMemory(1024 ** 3)).toBe('1Gi');
    expect(formatMemory(768 * 1024 ** 2)).toBe('768Mi');
  });

  it('counts rollout surge in peak pods', () => {
    expect(peakPods({ spec: { replicas: 1 } })).toBe(2);
    expect(peakPods({ spec: { replicas: 4 } })).toBe(5);
    expect(peakPods({ spec: { replicas: 3, strategy: { type: 'Recreate' } } })).toBe(3);
    expect(peakPods({ spec: { replicas: 1 } }, 6)).toBe(8);
  });
});

describe('validateResourcesFit', () => {
  const workload = { spec: { replicas: 1, template: { spec: { containers: [{ name: 'app' }] } } } };
  const quota = (hard: Record<string, string>, used: Record<string, string> = {}) => ({ metadata: { name: 'project-quota' }, spec: { hard }, status: { used } });

  it('passes when the quota leaves room for replicas and surge', () => {
    expect(() => validateResourcesFit(SOURCE_DEFAULT_RESOURCES, { workloads: [workload], quotas: [quota({ 'limits.memory': '2Gi', 'requests.cpu': '1' })], limitRanges: [], currentUsage: {} })).not.toThrow();
  });

  it('names the quota, the numbers and the fix when limits do not fit', () => {
    let error: any;
    try {
      validateResourcesFit({ ...valid, limits: { cpu: '1', memory: '2Gi' } }, {
        workloads: [workload], quotas: [quota({ 'limits.memory': '4Gi' }, { 'limits.memory': '1536Mi' })], limitRanges: [],
        currentUsage: { 'limits.memory': 512 * 1024 ** 2 },
      });
    } catch (e) { error = e; }
    expect(error).toBeInstanceOf(ResourceSettingsError);
    expect(error.status).toBe(409);
    expect(error.message).toContain('Memory limit 2Gi × 2 pods');
    expect(error.message).toContain('needs 4Gi');
    expect(error.message).toContain('ResourceQuota "project-quota" leaves 3Gi of 4Gi (limits.memory)');
  });

  it('reserves the autoscaling maximum and ignores scoped quotas', () => {
    const tight = quota({ 'requests.cpu': '1' });
    expect(() => validateResourcesFit(valid, { workloads: [workload], quotas: [tight], limitRanges: [], currentUsage: {}, maxReplicas: 5 })).toThrow(/× 7 pods/);
    expect(() => validateResourcesFit(valid, { workloads: [workload], quotas: [{ ...tight, spec: { ...tight.spec, scopes: ['Terminating'] } }], limitRanges: [], currentUsage: {}, maxReplicas: 5 })).not.toThrow();
  });

  it('checks one workload with surge before the first deploy', () => {
    expect(() => validateResourcesFit(valid, { workloads: [], quotas: [quota({ 'limits.cpu': '1' })], limitRanges: [], currentUsage: {} })).toThrow(/× 2 pods/);
  });

  it('enforces LimitRange max, min and ratio', () => {
    const range = (item: any) => [{ metadata: { name: 'project-defaults' }, spec: { limits: [{ type: 'Container', ...item }] } }];
    const fit = (limitRanges: any[]) => () => validateResourcesFit(valid, { workloads: [workload], quotas: [], limitRanges, currentUsage: {} });
    expect(fit(range({ max: { memory: '512Mi' } }))).toThrow('Memory limit 1Gi is above the maximum of 512Mi per container set by LimitRange "project-defaults"');
    expect(fit(range({ min: { cpu: '500m' } }))).toThrow(/CPU request 250m is below the minimum of 500m/);
    expect(fit(range({ maxLimitRequestRatio: { memory: '2' } }))).toThrow(/more than 2 times the request/);
    expect(fit(range({ max: { memory: '2Gi' }, min: { cpu: '100m' } }))).not.toThrow();
  });
});
