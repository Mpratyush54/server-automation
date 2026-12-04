/**
 * Argo CD repository credentials from the GitHub App: a per-project `cairn-repo-<id>` Secret in
 * `argocd` with Argo CD's GitHub App fields, created or replaced when the project's repository is
 * covered by an installation, deleted when it is not. The Kubernetes client is a fake.
 */
const mockSecretsApi = {
  createNamespacedSecret: jest.fn(),
  replaceNamespacedSecret: jest.fn(),
  deleteNamespacedSecret: jest.fn(),
};
jest.mock('@kubernetes/client-node', () => {
  const CoreV1Api = function CoreV1Api() {};
  return {
    KubeConfig: jest.fn().mockImplementation(() => ({
      loadFromCluster: jest.fn(), loadFromDefault: jest.fn(), makeApiClient: () => mockSecretsApi,
    })),
    CoreV1Api,
  };
});
jest.mock('../../../src/lib/kube-config', () => ({ loadKubeConfig: jest.fn() }));

const mockLoadGithubApp = jest.fn();
const mockListInstallations = jest.fn();
jest.mock('../../../src/lib/github-app', () => ({
  ...jest.requireActual('../../../src/lib/github-app'),
  loadGithubApp: () => mockLoadGithubApp(),
  listInstallations: () => mockListInstallations(),
}));

const mockProjects: any[] = [];
jest.mock('../../../src/config/database', () => ({
  getDb: jest.fn(async () => ({ getRepository: () => ({ find: jest.fn(async () => mockProjects) }) })),
}));

import {
  argoRepoSecretName,
  argoRepoUrl,
  buildArgoRepoSecret,
  deleteArgoRepoSecret,
  syncAllRepoCredentials,
  syncProjectRepoCredential,
  upsertArgoRepoSecret,
} from '../../../src/lib/argocd-repo-creds';

const PRIVATE_KEY = '-----BEGIN RSA PRIVATE KEY-----\nTEST-ONLY-NOT-A-REAL-KEY\n-----END RSA PRIVATE KEY-----\n';
const APP = { appId: '12345', slug: 'cairn', clientId: 'c', clientSecret: 's', webhookSecret: 'w', privateKey: PRIVATE_KEY };
const INSTALLATION = {
  id: 'i1', installationId: '987', accountLogin: 'acme', accountType: 'Organization',
  repositorySelection: 'selected', repositories: ['acme/shop'], suspendedAt: null,
} as any;
const PROJECT = { id: 'aaaaaaaa-1111-2222-3333-444444444444', repositoryUrl: 'https://github.com/acme/shop.git', isActive: true, deletedAt: null };
const SECRET_NAME = 'cairn-repo-aaaaaaaa-1111-2222-3333-444444444444';

const k8sError = (code: number) => Object.assign(new Error(`HTTP-Code: ${code}`), { code });

let warn: jest.SpyInstance;
beforeEach(() => {
  for (const fn of Object.values(mockSecretsApi)) fn.mockReset().mockResolvedValue({});
  mockLoadGithubApp.mockReset().mockResolvedValue(APP);
  mockListInstallations.mockReset().mockResolvedValue([INSTALLATION]);
  mockProjects.length = 0;
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => warn.mockRestore());

describe('secret shape', () => {
  it('names the Secret deterministically per project', () => {
    expect(argoRepoSecretName(PROJECT.id)).toBe(SECRET_NAME);
    expect(argoRepoSecretName(PROJECT.id)).toBe(argoRepoSecretName(PROJECT.id));
  });

  it('keeps an HTTPS GitHub URL, converts SSH form, and ignores non-GitHub URLs', () => {
    expect(argoRepoUrl('https://github.com/acme/shop.git')).toBe('https://github.com/acme/shop.git');
    expect(argoRepoUrl('git@github.com:acme/shop.git')).toBe('https://github.com/acme/shop');
    expect(argoRepoUrl('https://gitlab.com/acme/shop')).toBeNull();
    expect(argoRepoUrl(null)).toBeNull();
  });

  it('carries the Argo CD repository label and GitHub App fields', () => {
    const s = buildArgoRepoSecret({ projectId: PROJECT.id, repoUrl: 'https://github.com/acme/shop.git', appId: '12345', installationId: '987', privateKey: PRIVATE_KEY });
    expect(s.metadata).toMatchObject({
      name: SECRET_NAME,
      namespace: 'argocd',
      labels: { 'argocd.argoproj.io/secret-type': 'repository', 'app.kubernetes.io/managed-by': 'platform', 'platform.io/project': PROJECT.id },
    });
    expect(s.stringData).toEqual({
      type: 'git',
      url: 'https://github.com/acme/shop.git',
      githubAppID: '12345',
      githubAppInstallationID: '987',
      githubAppPrivateKey: PRIVATE_KEY,
    });
  });

  it('sets githubAppEnterpriseBaseUrl only for GitHub Enterprise', () => {
    const base = { projectId: PROJECT.id, repoUrl: 'https://github.com/acme/shop', appId: '1', installationId: '2', privateKey: PRIVATE_KEY };
    expect(buildArgoRepoSecret({ ...base, enterpriseBaseUrl: 'https://api.github.com' }).stringData).not.toHaveProperty('githubAppEnterpriseBaseUrl');
    expect(buildArgoRepoSecret({ ...base, enterpriseBaseUrl: 'https://ghe.example.com/api/v3' }).stringData)
      .toHaveProperty('githubAppEnterpriseBaseUrl', 'https://ghe.example.com/api/v3');
  });
});

describe('create / update / delete', () => {
  const body = () => buildArgoRepoSecret({ projectId: PROJECT.id, repoUrl: 'https://github.com/acme/shop', appId: '1', installationId: '2', privateKey: PRIVATE_KEY });

  it('creates the Secret when it does not exist', async () => {
    expect(await upsertArgoRepoSecret(body(), mockSecretsApi)).toBe('created');
    expect(mockSecretsApi.createNamespacedSecret).toHaveBeenCalledWith({ namespace: 'argocd', body: body() });
    expect(mockSecretsApi.replaceNamespacedSecret).not.toHaveBeenCalled();
  });

  it('replaces the Secret when it already exists (409 on create)', async () => {
    mockSecretsApi.createNamespacedSecret.mockRejectedValue(k8sError(409));
    expect(await upsertArgoRepoSecret(body(), mockSecretsApi)).toBe('updated');
    expect(mockSecretsApi.replaceNamespacedSecret).toHaveBeenCalledWith({ name: SECRET_NAME, namespace: 'argocd', body: body() });
  });

  it('propagates other create errors', async () => {
    mockSecretsApi.createNamespacedSecret.mockRejectedValue(k8sError(403));
    await expect(upsertArgoRepoSecret(body(), mockSecretsApi)).rejects.toThrow('403');
    expect(mockSecretsApi.replaceNamespacedSecret).not.toHaveBeenCalled();
  });

  it('deletes the Secret and treats a missing one as absent', async () => {
    expect(await deleteArgoRepoSecret(PROJECT.id, mockSecretsApi)).toBe('deleted');
    expect(mockSecretsApi.deleteNamespacedSecret).toHaveBeenCalledWith({ name: SECRET_NAME, namespace: 'argocd' });
    mockSecretsApi.deleteNamespacedSecret.mockRejectedValue(k8sError(404));
    expect(await deleteArgoRepoSecret(PROJECT.id, mockSecretsApi)).toBe('absent');
    mockSecretsApi.deleteNamespacedSecret.mockRejectedValue(k8sError(500));
    await expect(deleteArgoRepoSecret(PROJECT.id, mockSecretsApi)).rejects.toThrow('500');
  });
});

describe('syncProjectRepoCredential', () => {
  it('writes the credential when an installation covers the repository', async () => {
    expect(await syncProjectRepoCredential(PROJECT)).toBe('created');
    const { body } = mockSecretsApi.createNamespacedSecret.mock.calls[0][0];
    expect(body.metadata.name).toBe(SECRET_NAME);
    expect(body.stringData).toMatchObject({ url: PROJECT.repositoryUrl, githubAppID: '12345', githubAppInstallationID: '987', githubAppPrivateKey: PRIVATE_KEY });
    expect(mockSecretsApi.deleteNamespacedSecret).not.toHaveBeenCalled();
  });

  it('updates an existing credential', async () => {
    mockSecretsApi.createNamespacedSecret.mockRejectedValue(k8sError(409));
    expect(await syncProjectRepoCredential(PROJECT)).toBe('updated');
    expect(mockSecretsApi.replaceNamespacedSecret.mock.calls[0][0].body.stringData.githubAppInstallationID).toBe('987');
  });

  it.each([
    ['the installation does not cover the repository', () => mockListInstallations.mockResolvedValue([{ ...INSTALLATION, repositories: ['acme/other'] }])],
    ['the installation is suspended', () => mockListInstallations.mockResolvedValue([{ ...INSTALLATION, suspendedAt: new Date() }])],
    ['no GitHub App is connected', () => mockLoadGithubApp.mockResolvedValue(null)],
  ])('deletes the credential when %s', async (_label, arrange) => {
    arrange();
    expect(await syncProjectRepoCredential(PROJECT)).toBe('deleted');
    expect(mockSecretsApi.deleteNamespacedSecret).toHaveBeenCalledWith({ name: SECRET_NAME, namespace: 'argocd' });
    expect(mockSecretsApi.createNamespacedSecret).not.toHaveBeenCalled();
  });

  it('deletes the credential when the project is unlinked, moved off GitHub or deleted', async () => {
    for (const p of [
      { ...PROJECT, repositoryUrl: null },
      { ...PROJECT, repositoryUrl: 'https://gitlab.com/acme/shop' },
      { ...PROJECT, isActive: false, deletedAt: new Date() },
    ]) {
      mockSecretsApi.deleteNamespacedSecret.mockClear();
      expect(await syncProjectRepoCredential(p)).toBe('deleted');
      expect(mockSecretsApi.deleteNamespacedSecret).toHaveBeenCalledWith({ name: SECRET_NAME, namespace: 'argocd' });
    }
    expect(mockSecretsApi.createNamespacedSecret).not.toHaveBeenCalled();
  });

  it('never throws and never logs the private key', async () => {
    mockSecretsApi.createNamespacedSecret.mockRejectedValue(Object.assign(new Error(`forbidden ${PRIVATE_KEY}`), { code: 403 }));
    expect(await syncProjectRepoCredential(PROJECT)).toBe('error');
    expect(warn).toHaveBeenCalled();
    const logged = warn.mock.calls.flat().join(' ');
    expect(logged).toContain(PROJECT.id);
    expect(logged).not.toContain('TEST-ONLY-NOT-A-REAL-KEY');
  });
});

describe('syncAllRepoCredentials', () => {
  it('applies covered projects and removes the rest', async () => {
    mockProjects.push(
      PROJECT,
      { id: 'bbbbbbbb-1111-2222-3333-444444444444', repositoryUrl: 'https://github.com/acme/other', isActive: true, deletedAt: null },
    );
    const out = await syncAllRepoCredentials();
    expect(out).toEqual({ [PROJECT.id]: 'created', 'bbbbbbbb-1111-2222-3333-444444444444': 'deleted' });
    expect(mockListInstallations).toHaveBeenCalledTimes(1);
    expect(mockSecretsApi.deleteNamespacedSecret).toHaveBeenCalledWith({ name: 'cairn-repo-bbbbbbbb-1111-2222-3333-444444444444', namespace: 'argocd' });
  });

  it('uses the installations it is given (after an installation sync)', async () => {
    mockProjects.push(PROJECT);
    const out = await syncAllRepoCredentials({ installations: [] });
    expect(out[PROJECT.id]).toBe('deleted');
    expect(mockListInstallations).not.toHaveBeenCalled();
  });
});
