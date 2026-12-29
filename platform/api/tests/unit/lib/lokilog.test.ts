import axios from 'axios';

jest.mock('axios');
const mockPost = axios.post as jest.MockedFunction<typeof axios.post>;

import { forwardToLoki, lokiTimestampNs } from '../../../src/lib/lokilog';

describe('Loki Log Library', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.LOKI_URL;
    delete process.env.OBSERVABILITY_LOKI_URL;
    delete process.env.OBSERVABILITY_LOKI_SCOPE;
    delete process.env.PLATFORM_OBSERVABILITY;
    mockPost.mockReset();
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('sends logs with the labels observability scopes on', async () => {
    process.env.LOKI_URL = 'http://loki:3100';
    mockPost.mockResolvedValue({ status: 204 } as any);

    await forwardToLoki([{
      projectId: 'proj-1', environment: 'production', serviceName: 'my-service', level: 'INFO',
      message: 'Test log', hostname: 'pod-abc', commitSha: 'deadbeef', timestamp: '2026-01-02T03:04:05.000Z',
    }]);

    expect(mockPost).toHaveBeenCalledTimes(1);
    const [url, body, opts] = mockPost.mock.calls[0] as any[];
    expect(url).toBe('http://loki:3100/loki/api/v1/push');
    expect(opts).toEqual(expect.objectContaining({ timeout: 3000 }));
    expect(body.streams).toHaveLength(1);
    expect(body.streams[0].stream).toEqual({
      platform_project_id: 'proj-1',
      service_name: 'my-service',
      deployment_environment: 'production',
      level: 'info',
    });
    // The log's own timestamp, not the time of forwarding.
    expect(body.streams[0].values[0][0]).toBe(`${Date.parse('2026-01-02T03:04:05.000Z')}000000`);
  });

  it('groups lines of the same stream together', async () => {
    process.env.LOKI_URL = 'http://loki:3100';
    mockPost.mockResolvedValue({ status: 204 } as any);
    const base = { projectId: 'p', environment: 'e', serviceName: 's', message: 'm' };
    await forwardToLoki([{ ...base, level: 'INFO' }, { ...base, level: 'INFO' }, { ...base, level: 'ERROR' }]);
    const body = mockPost.mock.calls[0][1] as any;
    expect(body.streams).toHaveLength(2);
    expect(body.streams[0].values).toHaveLength(2);
  });

  it('puts the project id in structured metadata in metadata scope mode', async () => {
    process.env.LOKI_URL = 'http://loki:3100';
    process.env.OBSERVABILITY_LOKI_SCOPE = 'metadata';
    mockPost.mockResolvedValue({ status: 204 } as any);
    await forwardToLoki([{ projectId: 'p', environment: 'e', serviceName: 's', level: 'INFO', message: 'm' }]);
    const body = mockPost.mock.calls[0][1] as any;
    expect(body.streams[0].stream.platform_project_id).toBeUndefined();
    expect(body.streams[0].values[0][2]).toEqual({ platform_project_id: 'p' });
  });

  it('uses the observability Loki URL when the profile is installed', async () => {
    process.env.PLATFORM_OBSERVABILITY = 'enabled';
    mockPost.mockResolvedValue({ status: 204 } as any);

    await forwardToLoki([{ projectId: 'p', environment: 'e', serviceName: 's', level: 'INFO', message: 'm' }]);

    expect(mockPost).toHaveBeenCalledWith(
      'http://loki.monitoring.svc:3100/loki/api/v1/push',
      expect.any(Object),
      expect.any(Object)
    );
  });

  it('does nothing when Loki is not configured', async () => {
    await forwardToLoki([{ projectId: 'p', level: 'INFO', message: 'm' }]);
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('should handle errors silently', async () => {
    process.env.LOKI_URL = 'http://loki:3100';
    mockPost.mockRejectedValue(new Error('Connection refused'));

    await expect(
      forwardToLoki([{ projectId: 'p', environment: 'e', serviceName: 's', level: 'INFO', message: 'm' }])
    ).resolves.not.toThrow();
  });

  it('lokiTimestampNs falls back to now for bad input', () => {
    const before = Date.now();
    const ns = Number(lokiTimestampNs('not a date').slice(0, -6));
    expect(ns).toBeGreaterThanOrEqual(before);
    expect(lokiTimestampNs(new Date(1000))).toBe('1000000000');
  });
});
