// Mock ESM modules before any imports
jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: class {
    loadFromDefault() {}
    makeApiClient() {
      return {};
    }
  },
  CustomObjectsApi: class {}
}));

jest.mock('../../src/lib/k8s', () => ({
  checkK8sConnection: jest.fn().mockResolvedValue(true),
  getK8sNodes: jest.fn().mockResolvedValue([]),
  getK8sNodeMetrics: jest.fn().mockResolvedValue({ metricsAvailable: false, nodes: [] }),
  getK8sNamespaces: jest.fn().mockResolvedValue([]),
  getK8sPods: jest.fn().mockResolvedValue([]),
  getPodLogs: jest.fn().mockResolvedValue(''),
  deletePod: jest.fn().mockResolvedValue(true),
  updateArgoCDApp: jest.fn().mockResolvedValue(true),
}));

// MOCK DATABASE & MONGO CONNECTIONS
import { fakeAuditQuery } from '../helpers/fake-audit-query';
import bcrypt from 'bcryptjs';

const TEST_PASSWORD = 'TestPass123';
const TEST_HASH = bcrypt.hashSync(TEST_PASSWORD, 4);

const mockUser = {
  id: '00000000-0000-0000-0000-000000000001',
  name: 'DevOps Boss',
  email: 'devops@@pratyushes.dev',
  username: 'devops',
  passwordHash: TEST_HASH,
  role: 'devops' // matches UserRole.DEVOPS
};

const mockProject = {
  id: 'p1111111-1111-1111-1111-111111111111',
  name: 'test-project',
  stack: 'nodejs',
  environments: [],
  deployments: []
};

const mockEnvironment = {
  id: 'e1111111-1111-1111-1111-111111111111',
  name: 'development',
  namespace: 'test-project-development',
  domain: 'test-project-development.example.com',
  projectId: 'p1111111-1111-1111-1111-111111111111'
};

const mockAuditLog = {
  id: 'a1111111-1111-1111-1111-111111111111',
  userId: '00000000-0000-0000-0000-000000000001',
  action: 'database.provisioned',
  targetType: 'Project',
  targetId: 'p1111111-1111-1111-1111-111111111111',
  createdAt: new Date()
};

const mockUserRepository = {
  findOne: jest.fn().mockImplementation(({ where }) => {
    if (where.email === 'devops@@pratyushes.dev' || where.username === 'devops' || where.id === mockUser.id) {
      return Promise.resolve(mockUser);
    }
    if (where.email === 'dev@@pratyushes.dev' || where.id === '00000002') {
      return Promise.resolve({
        id: '00000002',
        name: 'Dev Boss',
        email: 'dev@@pratyushes.dev',
        role: 'developer'
      });
    }
    return Promise.resolve(null);
  }),
  save: jest.fn().mockImplementation((user) => Promise.resolve(user)),
};

const mockProjectRepository = {
  find: jest.fn().mockResolvedValue([mockProject]),
  findOne: jest.fn().mockResolvedValue(mockProject),
  create: jest.fn().mockImplementation((data) => ({ id: 'p1111111-1111-1111-1111-111111111111', ...data })),
  save: jest.fn().mockImplementation((data) => Promise.resolve(data)),
};

const mockEnvironmentRepository = {
  findOne: jest.fn().mockResolvedValue(mockEnvironment),
  create: jest.fn().mockImplementation((data) => ({ id: 'e1111111-1111-1111-1111-111111111111', ...data })),
  save: jest.fn().mockImplementation((data) => Promise.resolve(data)),
};

const mockAuditLogRepository = {
  find: jest.fn().mockResolvedValue([mockAuditLog]),
  createQueryBuilder: () => fakeAuditQuery([mockAuditLog]),
  create: jest.fn().mockImplementation((data) => data),
  save: jest.fn().mockImplementation((data) => Promise.resolve(data)),
};

const mockDataSource = {
  getRepository: jest.fn().mockImplementation((entity) => {
    const name = typeof entity === 'string' ? entity : entity.name;
    if (name === 'User') return mockUserRepository;
    if (name === 'Project') return mockProjectRepository;
    if (name === 'Environment') return mockEnvironmentRepository;
    if (name === 'AuditLog') return mockAuditLogRepository;
    // No MFA enrolled (#24): login completes after the password (enrolment-only session for devops).
    if (name === 'UserMfa') return { findOne: jest.fn().mockResolvedValue(null) };
    return {};
  }),
};

jest.mock('../../src/config/database', () => ({
  getDb: jest.fn().mockImplementation(() => Promise.resolve(mockDataSource)),
}));

jest.mock('../../src/config/mongoose', () => ({
  connectMongo: jest.fn().mockResolvedValue(true),
}));

jest.mock('../../src/lib/lokilog', () => ({
  forwardToLoki: jest.fn().mockResolvedValue(true),
}));

// Route delegates provisioning and credential persistence to the isolated helper.
jest.mock('../../src/lib/project-db-ensure', () => {
  const creds = {
    dbName: 'plat_project_id_environment', username: 'plat_project_id_environment_user',
    password: 'test-password', host: 'localhost', port: 5432,
  };
  return {
    ensurePostgresForProject: jest.fn().mockResolvedValue({ status: 'ready', creds }),
    // Step primitives used by the step-logged provisioning operation (lib/db-provision-op).
    resolvePostgresIdentity: jest.fn().mockResolvedValue(creds),
    applyPostgresRoleAndDatabase: jest.fn().mockResolvedValue({ createdRole: true, createdDatabase: true }),
    dropPostgresRoleAndDatabase: jest.fn().mockResolvedValue(undefined),
    persistPostgresCreds: jest.fn().mockResolvedValue(undefined),
    POSTGRES_PASSWORD_SECRET: 'POSTGRES_PASSWORD',
    requireProjectEnvironment: jest.fn().mockResolvedValue({ id: 'e1111111-1111-1111-1111-111111111111', name: 'development' }),
    UnknownEnvironmentError: class UnknownEnvironmentError extends Error {
      readonly code = 'unknown_environment';
      constructor(environment: string) { super(`This project has no environment named "${environment}".`); }
    },
  };
});

import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import apiRouter from '../../src/routes/api';

describe('Frontend & Backend Integration Tests', () => {
  let app: express.Express;
  const JWT_SECRET = process.env.JWT_SECRET || 'plat-super-secret-key';
  let portalToken: string;

  beforeAll(() => {
    // The API never falls back to a default secret; tests must configure it.
    process.env.JWT_SECRET = JWT_SECRET;
    app = express();
    app.use(express.json());
    app.use('/api', apiRouter);

    // Create a mock token signed using the platform secret
    portalToken = jwt.sign(
      { id: mockUser.id, email: mockUser.email, name: mockUser.name, role: mockUser.role },
      JWT_SECRET,
      { expiresIn: '24h' }
    );
  });

  describe('POST /api/auth/login', () => {
    it('should authenticate a valid user and return a JWT token with user object', async () => {
      const res = await request(app)
        .post('/api/auth/login')
        .send({ email: 'devops@@pratyushes.dev', password: TEST_PASSWORD });

      expect(res.status).toBe(200);
      expect(res.body.token).toBeDefined();
      expect(res.body.user.email).toBe('devops@@pratyushes.dev');
      expect(res.body.user.role).toBe('devops');
      expect(mockUserRepository.findOne).toHaveBeenCalled();
    });

    it('should return 401 when email is unknown', async () => {
      const res = await request(app)
        .post('/api/auth/login')
        .send({ email: 'unknown@@pratyushes.dev', password: TEST_PASSWORD });

      expect(res.status).toBe(401);
      expect(res.body.error).toBeDefined();
    });
  });

  describe('GET /api/projects', () => {
    it('should require authentication and return projects list', async () => {
      const res = await request(app)
        .get('/api/projects')
        .set('Authorization', `Bearer ${portalToken}`);

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body[0].name).toBe('test-project');
    });

    it('should return 401 if token is missing', async () => {
      const res = await request(app).get('/api/projects');
      expect(res.status).toBe(401);
    });
  });

  describe('POST /api/projects/:projectId/databases/provision', () => {
    it('should provision a Postgres database for DevOps user', async () => {
      const res = await request(app)
        .post(`/api/projects/${mockProject.id}/databases/provision`)
        .set('Authorization', `Bearer ${portalToken}`)
        .send({ environment: 'development' });

      expect(res.status).toBe(201);
      expect(res.body.dbName).toBe('plat_project_id_environment');
      expect(res.body.username).toBe('plat_project_id_environment_user');
      expect(res.body.password).toBeDefined();
      expect(res.body.host).toBe('localhost');
      expect(res.body.port).toBe(5432);
    });

    it('refuses an environment name the project does not have', async () => {
      const ensure = jest.requireMock('../../src/lib/project-db-ensure');
      ensure.requireProjectEnvironment.mockRejectedValueOnce(new ensure.UnknownEnvironmentError('postgres'));
      const res = await request(app)
        .post(`/api/projects/${mockProject.id}/databases/provision`)
        .set('Authorization', `Bearer ${portalToken}`)
        .send({ environment: 'postgres' });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('unknown_environment');
      expect(res.body.error).toContain('postgres');
      expect(ensure.persistPostgresCreds).not.toHaveBeenCalledWith(expect.anything(), 'postgres', expect.anything(), expect.anything());
    });

    it('should fail with 403 Forbidden for a regular developer user', async () => {
      const devToken = jwt.sign(
        { id: '00000002', email: 'dev@@pratyushes.dev', name: 'Dev', role: 'developer' },
        JWT_SECRET,
        { expiresIn: '24h' }
      );

      const res = await request(app)
        .post(`/api/projects/${mockProject.id}/databases/provision`)
        .set('Authorization', `Bearer ${devToken}`)
        .send({ environment: 'development' });

      expect(res.status).toBe(403);
    });
  });

  describe('GET /api/audit-logs', () => {
    it('should fetch audit logs for authorized user', async () => {
      const res = await request(app)
        .get('/api/audit-logs')
        .set('Authorization', `Bearer ${portalToken}`);

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body[0].action).toBe('database.provisioned');
    });
  });
});
