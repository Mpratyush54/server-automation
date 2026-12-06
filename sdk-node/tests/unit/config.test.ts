import { ConfigClient } from '../../src/config';

describe('ConfigClient', () => {
  let configClient: ConfigClient;
  let mockHttp: any;

  beforeEach(() => {
    mockHttp = {
      get: jest.fn(),
      defaults: { baseURL: '' },
    };
    configClient = new ConfigClient(mockHttp);
    jest.clearAllMocks();
  });

  describe('configure', () => {
    it('should set project and environment context', () => {
      configClient.configure('my-project', 'production');
      // Internal state is private, but loadAll will use it
      expect(() => configClient.configure('my-project', 'production')).not.toThrow();
    });
  });

  describe('loadAll', () => {
    it('should fetch and cache config values', async () => {
      mockHttp.get.mockResolvedValue({
        data: { KEY1: 'value1', KEY2: 'value2' },
      });

      configClient.configure('my-project', 'production');
      await configClient.loadAll();

      expect(mockHttp.get).toHaveBeenCalledWith('/api/sdk/config', {
        params: { projectId: 'my-project', environmentId: 'production' },
      });
    });

    it('should handle errors silently', async () => {
      mockHttp.get.mockRejectedValue(new Error('Network error'));
      configClient.configure('my-project', 'production');

      await expect(configClient.loadAll()).resolves.not.toThrow();
    });

    it('should return early when not configured', async () => {
      await configClient.loadAll();
      expect(mockHttp.get).not.toHaveBeenCalled();
    });
  });

  describe('get', () => {
    it('should return cached value for existing key', async () => {
      mockHttp.get.mockResolvedValue({ data: { MY_KEY: 'my-value' } });
      configClient.configure('p', 'e');
      await configClient.loadAll();

      expect(configClient.get('MY_KEY')).toBe('my-value');
    });

    it('should convert "true" string to boolean', async () => {
      mockHttp.get.mockResolvedValue({ data: { FLAG: 'true' } });
      configClient.configure('p', 'e');
      await configClient.loadAll();

      expect(configClient.get('FLAG')).toBe(true);
    });

    it('should convert "false" string to boolean', async () => {
      mockHttp.get.mockResolvedValue({ data: { FLAG: 'false' } });
      configClient.configure('p', 'e');
      await configClient.loadAll();

      expect(configClient.get('FLAG')).toBe(false);
    });

    it('should return default value for missing key', () => {
      expect(configClient.get('MISSING', 'default')).toBe('default');
    });

    it('should return null for missing key without default', () => {
      expect(configClient.get('MISSING')).toBeNull();
    });
  });

  describe('setFallbacks', () => {
    it('serves fallbacks for keys the remote config does not have', () => {
      configClient.setFallbacks({ MONGO_URI: 'mongodb://u:p@db/app', MONGO_DB: 'app', SKIP: undefined });
      expect(configClient.get('MONGO_URI')).toBe('mongodb://u:p@db/app');
      expect(configClient.get('MONGO_DB')).toBe('app');
      expect(configClient.get('SKIP', 'd')).toBe('d');
    });

    it('lets remote config win and survives a refresh', async () => {
      configClient.configure('p', 'e');
      configClient.setFallbacks({ MONGO_URI: 'from-credentials', MONGO_DB: 'app' });
      mockHttp.get.mockResolvedValue({ data: { MONGO_URI: 'from-config' } });
      await configClient.loadAll();
      expect(configClient.get('MONGO_URI')).toBe('from-config');
      mockHttp.get.mockResolvedValue({ data: {} });
      await configClient.loadAll();
      expect(configClient.get('MONGO_URI')).toBe('from-credentials');
      expect(configClient.get('MONGO_DB')).toBe('app');
    });
  });

  describe('envConflicts / warnEnvConflicts', () => {
    it('lists Cairn variables the process environment sets with another value, names only', async () => {
      mockHttp.get.mockResolvedValue({ data: { EMAIL_PROVIDER: 'ses', SAME: 'x', ONLY_CAIRN: 'y', API_KEY: 'cairn-secret', PLATFORM_URL: 'a', telemetry: { enabled: true } } });
      configClient.configure('p', 'e');
      await configClient.loadAll();
      const env = { EMAIL_PROVIDER: 'brevo', SAME: 'x', API_KEY: 'env-secret', PLATFORM_URL: 'b', telemetry: 'z' };
      expect(configClient.envConflicts(env)).toEqual(['API_KEY', 'EMAIL_PROVIDER']);
      const log = jest.fn();
      expect(configClient.warnEnvConflicts(env, log)).toEqual(['API_KEY', 'EMAIL_PROVIDER']);
      expect(log).toHaveBeenCalledTimes(1);
      const msg = log.mock.calls[0][0] as string;
      expect(msg).toContain('API_KEY, EMAIL_PROVIDER');
      for (const v of ['cairn-secret', 'env-secret', 'brevo', 'ses']) expect(msg).not.toContain(v);
      // Precedence is unchanged: config() still returns Cairn's value.
      expect(configClient.get('EMAIL_PROVIDER')).toBe('ses');
    });

    it('stays quiet when nothing differs', () => {
      const log = jest.fn();
      expect(configClient.warnEnvConflicts({ A: '1' }, log)).toEqual([]);
      expect(log).not.toHaveBeenCalled();
    });
  });

  describe('startBackgroundRefresh / stopBackgroundRefresh', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('should periodically refresh config', async () => {
      mockHttp.get.mockResolvedValue({ data: {} });
      configClient.configure('p', 'e');

      configClient.startBackgroundRefresh();

      await configClient.loadAll();
      const initialCallCount = mockHttp.get.mock.calls.length;

      jest.advanceTimersByTime(30000);

      expect(mockHttp.get.mock.calls.length).toBeGreaterThan(initialCallCount);

      configClient.stopBackgroundRefresh();
    });

    it('should stop refreshing when stopBackgroundRefresh is called', async () => {
      configClient.configure('p', 'e');
      configClient.startBackgroundRefresh();
      configClient.stopBackgroundRefresh();

      jest.advanceTimersByTime(60000);
      // No error should occur
    });
  });
});
