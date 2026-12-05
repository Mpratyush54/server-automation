import axios from 'axios';
import { PlatformClient, PlatformOptions } from '../../src/client';

jest.mock('axios');
jest.mock('../../src/db/postgres', () => ({
  PostgresManager: jest.fn().mockImplementation(() => ({
    connect: jest.fn().mockResolvedValue(undefined),
    disconnect: jest.fn().mockResolvedValue(undefined),
    isConnected: true,
    health: { connected: true, poolSize: 10 },
  })),
}));
jest.mock('../../src/db/mongo', () => ({
  MongoManager: jest.fn().mockImplementation(() => ({
    connect: jest.fn().mockResolvedValue(undefined),
    disconnect: jest.fn().mockResolvedValue(undefined),
    isConnected: true,
    health: { connected: true },
  })),
}));
jest.mock('../../src/db/redis', () => ({
  RedisManager: jest.fn().mockImplementation(() => ({
    connect: jest.fn().mockResolvedValue(undefined),
    disconnect: jest.fn().mockResolvedValue(undefined),
    isConnected: true,
    health: { connected: true },
  })),
}));

describe('PlatformClient Integration', () => {
  let client: PlatformClient;
  let mockAxiosInstance: any;

  beforeEach(() => {
    jest.useFakeTimers();
    mockAxiosInstance = {
      post: jest.fn().mockResolvedValue({ data: {} }),
      get: jest.fn().mockResolvedValue({ data: {} }),
      put: jest.fn().mockResolvedValue({}),
      defaults: { baseURL: '' },
      create: jest.fn().mockReturnThis(),
    };

    (axios.create as jest.Mock).mockReturnValue(mockAxiosInstance);
    client = new PlatformClient();
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('init', () => {
    it('should initialize with default options', async () => {
      mockAxiosInstance.post
        .mockResolvedValueOnce({ data: { id: 'reg-1' } }) // register
        .mockResolvedValueOnce({ data: {} }); // heartbeat
      mockAxiosInstance.get.mockResolvedValue({ data: {} }); // config

      await client.init({
        projectName: 'test-project',
        platformUrl: 'http://localhost:3000',
      });

      expect(mockAxiosInstance.post).toHaveBeenCalledWith('/api/sdk/register', expect.objectContaining({
        projectName: 'test-project',
      }));
    });

    it('should handle registration failure gracefully', async () => {
      mockAxiosInstance.post.mockRejectedValue(new Error('Registration failed'));
      mockAxiosInstance.get.mockResolvedValue({ data: {} });

      await expect(client.init({
        projectName: 'test-project',
        platformUrl: 'http://localhost:3000',
      })).resolves.not.toThrow();
    });

    it('should configure DB managers when databases are specified', async () => {
      mockAxiosInstance.post
        .mockResolvedValueOnce({ data: { id: 'reg-1' } })
        .mockResolvedValue({ data: { postgres: {}, mongo: {}, redis: {} } });
      mockAxiosInstance.get.mockResolvedValue({ data: {} });

      await client.init({
        projectName: 'test-project',
        platformUrl: 'http://localhost:3000',
        databases: ['postgres', 'mongo', 'redis'],
      });

      expect(client.db.postgres).toBeDefined();
      expect(client.db.mongo).toBeDefined();
      expect(client.db.redis).toBeDefined();
    });

    it('should set baseURL on the http instance', async () => {
      mockAxiosInstance.post.mockResolvedValue({ data: {} });
      mockAxiosInstance.get.mockResolvedValue({ data: {} });

      await client.init({
        projectName: 'test-project',
        platformUrl: 'http://localhost:3000',
      });

      expect(mockAxiosInstance.defaults.baseURL).toBe('http://localhost:3000');
    });

    it('takes the environment and API URL from the Cairn environment variables when not passed', async () => {
      process.env.PLATFORM_ENVIRONMENT = 'production';
      process.env.PLATFORM_URL = 'http://platform-api.platform.svc.cluster.local:3000';
      try {
        mockAxiosInstance.post.mockResolvedValue({ data: {} });
        mockAxiosInstance.get.mockResolvedValue({ data: {} });
        await client.init({ projectName: 'test-project' });
        expect(mockAxiosInstance.defaults.baseURL).toBe('http://platform-api.platform.svc.cluster.local:3000');
        expect(mockAxiosInstance.post).toHaveBeenCalledWith('/api/sdk/register', expect.objectContaining({ environmentName: 'production' }));
      } finally {
        delete process.env.PLATFORM_ENVIRONMENT;
        delete process.env.PLATFORM_URL;
      }
    });

    it('prefers explicit options over the environment variables, and defaults to development', async () => {
      process.env.PLATFORM_URL = 'http://ignored';
      try {
        mockAxiosInstance.post.mockResolvedValue({ data: {} });
        mockAxiosInstance.get.mockResolvedValue({ data: {} });
        await client.init({ projectName: 'test-project', platformUrl: 'http://explicit', environmentName: undefined });
        expect(mockAxiosInstance.defaults.baseURL).toBe('http://explicit');
        expect(mockAxiosInstance.post).toHaveBeenCalledWith('/api/sdk/register', expect.objectContaining({ environmentName: 'development' }));
      } finally {
        delete process.env.PLATFORM_URL;
      }
    });
  });

  describe('database settings in config after init', () => {
    const mongoCreds = { uri: 'mongodb://app_user:pw@mongo:27017/plat_shop_development', database: 'plat_shop_development', user: 'app_user', poolSize: 5 };

    // The credentials request is what saves MONGO_URI/MONGO_DB on the server.
    function serve(configAfterEnsure: Record<string, string>, creds: Record<string, any>) {
      let ensured = false;
      mockAxiosInstance.get.mockImplementation(async (url: string) => {
        if (url === '/api/sdk/db-credentials') { ensured = true; return { data: creds }; }
        if (url === '/api/sdk/config') return { data: ensured ? configAfterEnsure : {} };
        return { data: {} };
      });
    }

    it('reloads config after the databases are ensured', async () => {
      mockAxiosInstance.post.mockResolvedValue({ data: {} });
      serve({ MONGO_URI: 'mongodb://from-config/db', MONGO_DB: 'db-from-config' }, { mongo: mongoCreds });

      await client.init({ projectName: 'shop', platformUrl: 'http://localhost:3000', databases: ['mongo'] });

      expect(client.config('MONGO_URI')).toBe('mongodb://from-config/db');
      expect(client.config('MONGO_DB')).toBe('db-from-config');
    });

    it('serves the issued credentials when the config does not include them', async () => {
      mockAxiosInstance.post.mockResolvedValue({ data: {} });
      serve({}, { mongo: mongoCreds });

      await client.init({ projectName: 'shop', platformUrl: 'http://localhost:3000', databases: ['mongo'] });

      expect(client.config('MONGO_URI')).toBe(mongoCreds.uri);
      expect(client.config('MONGO_DB')).toBe('plat_shop_development');
      expect(client.config('MONGO_USER')).toBe('app_user');
    });

    it('maps postgres and redis credentials and skips failed types', async () => {
      mockAxiosInstance.post.mockResolvedValue({ data: {} });
      serve({}, {
        postgres: { host: 'pg', port: 5432, user: 'pg_user', password: 'pg_pw', database: 'pg_db', poolSize: 10 },
        mongo: { status: 'error', error: 'unavailable' },
        redis: { host: 'redis', port: 6379, username: 'r_user', password: 'r_pw', keyPrefix: 'shop:', db: 0 },
      });

      await client.init({ projectName: 'shop', platformUrl: 'http://localhost:3000', databases: ['postgres', 'mongo', 'redis'] });

      expect(client.config('POSTGRES_HOST')).toBe('pg');
      expect(client.config('POSTGRES_PORT')).toBe('5432');
      expect(client.config('POSTGRES_USER')).toBe('pg_user');
      expect(client.config('POSTGRES_PASSWORD')).toBe('pg_pw');
      expect(client.config('POSTGRES_DB')).toBe('pg_db');
      expect(client.config('REDIS_HOST')).toBe('redis');
      expect(client.config('REDIS_PORT')).toBe('6379');
      expect(client.config('REDIS_USERNAME')).toBe('r_user');
      expect(client.config('REDIS_KEY_PREFIX')).toBe('shop:');
      expect(client.config('MONGO_URI')).toBeNull();
    });

    it('does not reload config when no databases are requested', async () => {
      mockAxiosInstance.post.mockResolvedValue({ data: {} });
      mockAxiosInstance.get.mockResolvedValue({ data: {} });

      await client.init({ projectName: 'shop', platformUrl: 'http://localhost:3000' });

      const configCalls = mockAxiosInstance.get.mock.calls.filter((c: any[]) => c[0] === '/api/sdk/config');
      expect(configCalls).toHaveLength(1);
    });
  });

  describe('config', () => {
    it('should delegate to configClient', async () => {
      mockAxiosInstance.post.mockResolvedValue({ data: {} });
      mockAxiosInstance.get.mockResolvedValue({ data: { MY_KEY: 'my-value' } });

      await client.init({
        projectName: 'test-project',
        platformUrl: 'http://localhost:3000',
      });

      expect(client.config('MY_KEY')).toBe('my-value');
    });
  });

  describe('shutdown', () => {
    it('should cleanup all resources', async () => {
      mockAxiosInstance.post.mockResolvedValue({ data: {} });
      mockAxiosInstance.get.mockResolvedValue({ data: {} });

      await client.init({
        projectName: 'test-project',
        platformUrl: 'http://localhost:3000',
        databases: ['postgres'],
      });

      await client.shutdown();

      expect(mockAxiosInstance.post).toHaveBeenCalledWith('/api/sdk/deregister', expect.objectContaining({
        projectId: 'test-project',
      }));
    });

    it('should handle shutdown errors gracefully', async () => {
      mockAxiosInstance.post.mockRejectedValue(new Error('Network error'));

      await expect(client.shutdown()).resolves.not.toThrow();
    });
  });

  describe('public sub-clients', () => {
    it('should expose registration client', () => {
      expect(client.registration).toBeDefined();
      expect(typeof client.registration.register).toBe('function');
    });

    it('should expose logger client', () => {
      expect(client.logger).toBeDefined();
      expect(typeof client.logger.info).toBe('function');
    });

    it('should expose configClient', () => {
      expect(client.configClient).toBeDefined();
      expect(typeof client.configClient.get).toBe('function');
    });

    it('should expose storage client', () => {
      expect(client.storage).toBeDefined();
      expect(typeof client.storage.upload).toBe('function');
    });
  });
});
