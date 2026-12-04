/**
 * Argo CD repository credentials for projects whose repository is covered by the connected
 * GitHub App (#35). Argo CD clones the repository itself, so without a credential it cannot read
 * a private repository ("could not read Username for 'https://github.com'") and the deploy waits
 * for a sync that never happens.
 *
 * For each covered project the API keeps one Secret in the `argocd` namespace, labelled
 * `argocd.argoproj.io/secret-type: repository`, carrying Argo CD's GitHub App fields (App id,
 * installation id, private key). Argo CD mints its own short-lived installation tokens from it.
 * The Secret is named after the project id, so it is found again without listing or reading
 * Secrets, and it is removed when the project no longer qualifies (repository changed or
 * unlinked, App disconnected, installation removed or no longer covering the repository,
 * project deleted).
 *
 * The private key is never logged. RBAC grants create/update/delete on Secrets in `argocd`
 * only, and the platform-argocd-repo-secrets admission policy confines those writes to Secrets
 * named `cairn-repo-*` with the repository label (see platform-api-rbac.yaml).
 */
import { getDb } from '../config/database';
import { Project } from '../entities/Project';
import type { GitAppInstallation } from '../entities/GitAppInstallation';
import { loadKubeConfig } from './kube-config';
import { parseGitRemote } from './git-remote';
import { installationCoversRepo, listInstallations, loadGithubApp, type GithubAppCredentials } from './github-app';

export const ARGO_NAMESPACE = 'argocd';
export const REPO_SECRET_PREFIX = 'cairn-repo-';
export const ARGO_SECRET_TYPE_LABEL = 'argocd.argoproj.io/secret-type';
const PROJECT_LABEL = 'platform.io/project';
const GITHUB_COM_HOSTS = new Set(['github.com', 'api.github.com']);

/** The Secret operations this module needs (CoreV1Api subset; tests pass a fake). */
export interface RepoSecretApi {
  createNamespacedSecret(p: { namespace: string; body: any }): Promise<any>;
  replaceNamespacedSecret(p: { name: string; namespace: string; body: any }): Promise<any>;
  deleteNamespacedSecret(p: { name: string; namespace: string }): Promise<any>;
}

let apiOverride: RepoSecretApi | null = null;

/** Test hook: replace the Kubernetes Secret client (null restores the real one). */
export function setRepoSecretApiForTests(api: RepoSecretApi | null): void {
  apiOverride = api;
}

/** Built lazily: client-node is ESM-only, so importing this module must not load it. */
async function secretApi(): Promise<RepoSecretApi> {
  if (apiOverride) return apiOverride;
  const k8s = await import('@kubernetes/client-node');
  const kc = new k8s.KubeConfig();
  loadKubeConfig(kc);
  return kc.makeApiClient(k8s.CoreV1Api) as unknown as RepoSecretApi;
}

function statusCode(err: any): number | undefined {
  for (const c of [err?.code, err?.statusCode, err?.response?.statusCode, err?.body?.code]) {
    if (typeof c === 'number') return c;
  }
  return undefined;
}

/** Short, key-free description of a failure for logs. */
function describeError(err: any): string {
  const code = statusCode(err);
  const msg = String(err?.message || err || 'unknown error').split('\n')[0].slice(0, 200);
  return code ? `HTTP ${code}: ${msg}` : msg;
}

export function argoRepoSecretName(projectId: string): string {
  return `${REPO_SECRET_PREFIX}${String(projectId).toLowerCase().replace(/[^a-z0-9-]/g, '')}`.slice(0, 253);
}

/**
 * The HTTPS URL Argo CD should match for a GitHub repository. The project's own URL is kept when
 * it is already HTTPS (Argo CD matches credentials against the Application's repoURL); other
 * forms (git@github.com:owner/repo) become https://github.com/owner/repo.
 */
export function argoRepoUrl(repositoryUrl: string | null | undefined): string | null {
  const remote = parseGitRemote(repositoryUrl);
  if (!remote || remote.provider !== 'github') return null;
  const raw = String(repositoryUrl).trim();
  return raw.startsWith('https://') ? raw : `https://github.com/${remote.owner}/${remote.repo}`;
}

export interface ArgoRepoSecretInput {
  projectId: string;
  repoUrl: string;
  appId: string;
  installationId: string;
  privateKey: string;
  /** GitHub Enterprise API base; ignored for github.com. */
  enterpriseBaseUrl?: string | null;
}

export function buildArgoRepoSecret(input: ArgoRepoSecretInput) {
  const stringData: Record<string, string> = {
    type: 'git',
    url: input.repoUrl,
    githubAppID: String(input.appId),
    githubAppInstallationID: String(input.installationId),
    githubAppPrivateKey: input.privateKey,
  };
  if (input.enterpriseBaseUrl) {
    let host = '';
    try { host = new URL(input.enterpriseBaseUrl).hostname.toLowerCase(); } catch { host = ''; }
    if (host && !GITHUB_COM_HOSTS.has(host)) stringData.githubAppEnterpriseBaseUrl = input.enterpriseBaseUrl;
  }
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    type: 'Opaque',
    metadata: {
      name: argoRepoSecretName(input.projectId),
      namespace: ARGO_NAMESPACE,
      labels: {
        [ARGO_SECRET_TYPE_LABEL]: 'repository',
        'app.kubernetes.io/managed-by': 'platform',
        [PROJECT_LABEL]: input.projectId,
      },
    },
    stringData,
  };
}

/** Create the Secret, or replace it when it already exists. */
export async function upsertArgoRepoSecret(body: ReturnType<typeof buildArgoRepoSecret>, client?: RepoSecretApi): Promise<'created' | 'updated'> {
  const api = client ?? (await secretApi());
  try {
    await api.createNamespacedSecret({ namespace: ARGO_NAMESPACE, body });
    return 'created';
  } catch (err) {
    if (statusCode(err) !== 409) throw err;
  }
  await api.replaceNamespacedSecret({ name: body.metadata.name, namespace: ARGO_NAMESPACE, body });
  return 'updated';
}

/** Delete the project's repository Secret; an absent Secret is not an error. */
export async function deleteArgoRepoSecret(projectId: string, client?: RepoSecretApi): Promise<'deleted' | 'absent'> {
  const api = client ?? (await secretApi());
  try {
    await api.deleteNamespacedSecret({ name: argoRepoSecretName(projectId), namespace: ARGO_NAMESPACE });
    return 'deleted';
  } catch (err) {
    if (statusCode(err) === 404) return 'absent';
    throw err;
  }
}

export type RepoCredentialOutcome = 'created' | 'updated' | 'deleted' | 'absent' | 'error';

export interface RepoCredentialProject {
  id: string;
  repositoryUrl?: string | null;
  isActive?: boolean;
  deletedAt?: Date | null;
}

export interface RepoCredentialContext {
  app?: GithubAppCredentials | null;
  installations?: GitAppInstallation[];
  api?: RepoSecretApi;
}

/**
 * Make the project's Argo CD repository credential match its current state: present when its
 * GitHub repository is covered by an installation of the connected App, absent otherwise.
 * Never throws; failures are logged without the key and reported as 'error'.
 */
export async function syncProjectRepoCredential(project: RepoCredentialProject, ctx: RepoCredentialContext = {}): Promise<RepoCredentialOutcome> {
  try {
    const api = ctx.api ?? (await secretApi());
    const repoUrl = project.isActive === false || project.deletedAt ? null : argoRepoUrl(project.repositoryUrl);
    const remote = repoUrl ? parseGitRemote(repoUrl) : null;
    if (!repoUrl || !remote) return await deleteArgoRepoSecret(project.id, api);
    const app = ctx.app !== undefined ? ctx.app : await loadGithubApp();
    if (!app) return await deleteArgoRepoSecret(project.id, api);
    const installations = ctx.installations ?? (await listInstallations());
    const inst = installations.find((i) => installationCoversRepo(i, remote.owner, remote.repo));
    if (!inst) return await deleteArgoRepoSecret(project.id, api);
    return await upsertArgoRepoSecret(buildArgoRepoSecret({
      projectId: project.id,
      repoUrl,
      appId: app.appId,
      installationId: inst.installationId,
      privateKey: app.privateKey,
    }), api);
  } catch (err) {
    console.warn(`[argo] repository credential for project ${project.id} not updated: ${describeError(err)}`);
    return 'error';
  }
}

/** Re-apply the repository credential of every project (after installations or the App change). */
export async function syncAllRepoCredentials(ctx: RepoCredentialContext = {}): Promise<Record<string, RepoCredentialOutcome>> {
  const out: Record<string, RepoCredentialOutcome> = {};
  const ds = await getDb();
  const projects = await ds.getRepository(Project).find({ select: ['id', 'repositoryUrl', 'isActive', 'deletedAt'] as any });
  const app = ctx.app !== undefined ? ctx.app : await loadGithubApp();
  const installations = ctx.installations ?? (app ? await listInstallations() : []);
  // A client that cannot be built is reported per project by syncProjectRepoCredential.
  const api = ctx.api ?? (await secretApi().catch(() => undefined));
  for (const p of projects as RepoCredentialProject[]) {
    out[p.id] = await syncProjectRepoCredential(p, { app, installations, api });
  }
  return out;
}

/** Fire-and-forget variant for request handlers. */
export function requestRepoCredentialSync(project: RepoCredentialProject): void {
  syncProjectRepoCredential(project).catch(() => undefined);
}

/** Fire-and-forget re-sync of every project (installation webhooks, App disconnect). */
export function requestAllRepoCredentialsSync(): void {
  syncAllRepoCredentials().catch((err) => console.warn(`[argo] repository credentials sync failed: ${describeError(err)}`));
}
