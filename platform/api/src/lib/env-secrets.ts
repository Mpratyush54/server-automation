/**
 * Secrets every environment namespace needs, written by the API so nobody has to create them by
 * hand (they used to be missing from new environments, which then failed with ImagePullBackOff or
 * an SDK without a token):
 *
 *  - `cairn-sdk` (Opaque): PLATFORM_URL, PLATFORM_SDK_TOKEN, PLATFORM_PROJECT_NAME and
 *    PLATFORM_ENVIRONMENT for the Cairn SDKs. The token is a
 *    server SDK credential bound to this project AND environment (`managed`, `environmentId`),
 *    minted once and reused on every deploy while it is active. Rotation revokes it and mints a
 *    new one. Apps load it with `envFrom: [{ secretRef: { name: cairn-sdk } }]`; workloads the
 *    platform generates (source builds, previews) reference it already.
 *  - `cairn-registry` (kubernetes.io/dockerconfigjson): the project's stored pull credential for
 *    a private registry such as ghcr.io. The namespace's `default` ServiceAccount lists it in
 *    imagePullSecrets, so pods from user manifests that set no imagePullSecrets of their own pull
 *    with it too.
 *
 * Secret values are never logged. RBAC (platform-namespace-baseline, bound only in project
 * namespaces) grants get/update/delete on these two names and create on Secrets, and the
 * platform-project-secrets / platform-project-serviceaccounts admission policies confine what
 * the API may write (see platform-api-rbac.yaml).
 */
import { randomBytes } from 'crypto';
import { getDb } from '../config/database';
import { Environment } from '../entities/Environment';
import { SdkCredential } from '../entities/SdkCredential';
import { ProjectRegistryCredential } from '../entities/ProjectRegistryCredential';
import { loadKubeConfig } from './kube-config';
import { decryptAppSecret, encryptAppSecret } from './git-app-store';

export const SDK_SECRET_NAME = 'cairn-sdk';
export const REGISTRY_SECRET_NAME = 'cairn-registry';
export const DEFAULT_SERVICE_ACCOUNT = 'default';
/** In-cluster API address; the namespace baseline allows egress to platform-api:3000. */
export const DEFAULT_PLATFORM_SDK_URL = 'http://platform-api.platform.svc.cluster.local:3000';

/** The Kubernetes calls this module makes (CoreV1Api subset; tests pass a fake). */
export interface EnvSecretApi {
  readNamespacedSecret(p: { name: string; namespace: string }): Promise<any>;
  createNamespacedSecret(p: { namespace: string; body: any }): Promise<any>;
  replaceNamespacedSecret(p: { name: string; namespace: string; body: any }): Promise<any>;
  deleteNamespacedSecret(p: { name: string; namespace: string }): Promise<any>;
  readNamespacedServiceAccount(p: { name: string; namespace: string }): Promise<any>;
  replaceNamespacedServiceAccount(p: { name: string; namespace: string; body: any }): Promise<any>;
}

let apiOverride: EnvSecretApi | null = null;

/** Test hook: replace the Kubernetes client (null restores the real one). */
export function setEnvSecretApiForTests(api: EnvSecretApi | null): void {
  apiOverride = api;
}

/** Built lazily: client-node is ESM-only, so importing this module must not load it. */
async function coreApi(): Promise<EnvSecretApi> {
  if (apiOverride) return apiOverride;
  const k8s = await import('@kubernetes/client-node');
  const kc = new k8s.KubeConfig();
  loadKubeConfig(kc);
  return kc.makeApiClient(k8s.CoreV1Api) as unknown as EnvSecretApi;
}

const unwrap = (r: any) => (r && r.body ? r.body : r);

export function statusCode(err: any): number | undefined {
  for (const c of [err?.code, err?.statusCode, err?.response?.statusCode, err?.body?.code]) {
    if (typeof c === 'number') return c;
  }
  return undefined;
}

/** Short, value-free description of a failure for logs and warnings. */
export function describeError(err: any): string {
  const code = statusCode(err);
  const msg = String(err?.message || err || 'unknown error').split('\n')[0].slice(0, 200);
  return code ? `HTTP ${code}: ${msg}` : msg;
}

const b64 = (v: string) => Buffer.from(v, 'utf8').toString('base64');

function sameData(a: Record<string, string> | undefined, b: Record<string, string>): boolean {
  const ka = Object.keys(a || {}).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && (a as Record<string, string>)[k] === b[k]);
}

/** An environment of a project. projectName goes into cairn-sdk (PLATFORM_PROJECT_NAME). */
export interface EnvRef { id: string; name: string; namespace: string; projectName: string }

function labels(projectId: string, envName: string): Record<string, string> {
  return { 'app.kubernetes.io/managed-by': 'platform', 'platform.io/project': projectId, 'platform.io/env': envName };
}

export type SecretOutcome = 'created' | 'updated' | 'unchanged';

/** Create the Secret, replace it when its data or type differ, or leave it alone. */
async function upsertSecret(api: EnvSecretApi, body: any): Promise<SecretOutcome> {
  const { name, namespace } = body.metadata;
  let current: any;
  try {
    current = unwrap(await api.readNamespacedSecret({ name, namespace }));
  } catch (err) {
    if (statusCode(err) !== 404) throw err;
    await api.createNamespacedSecret({ namespace, body });
    return 'created';
  }
  const sameLabels = Object.entries(body.metadata.labels as Record<string, string>)
    .every(([k, v]) => current?.metadata?.labels?.[k] === v);
  if (current?.type === body.type && sameData(current?.data, body.data) && sameLabels) return 'unchanged';
  if (current?.type && current.type !== body.type) {
    // The type of a Secret is immutable: replace it by delete + create.
    await api.deleteNamespacedSecret({ name, namespace });
    await api.createNamespacedSecret({ namespace, body });
    return 'updated';
  }
  await api.replaceNamespacedSecret({
    name, namespace,
    body: { ...body, metadata: { ...body.metadata, resourceVersion: current?.metadata?.resourceVersion } },
  });
  return 'updated';
}

/** Delete a Secret; an absent one is not an error. */
async function deleteSecretIfPresent(api: EnvSecretApi, namespace: string, name: string): Promise<'deleted' | 'absent'> {
  try {
    await api.deleteNamespacedSecret({ name, namespace });
    return 'deleted';
  } catch (err) {
    if (statusCode(err) === 404) return 'absent';
    throw err;
  }
}

// ── cairn-sdk ────────────────────────────────────────────────────────────────

/** URL the SDKs in project namespaces call: PLATFORM_SDK_URL, else the in-cluster Service. */
export function platformSdkUrl(): string {
  return (process.env.PLATFORM_SDK_URL || DEFAULT_PLATFORM_SDK_URL).trim().replace(/\/+$/, '');
}

export function newSdkToken(): string {
  return `sdk_live_${randomBytes(16).toString('hex')}`;
}

/** Keys of cairn-sdk; the platform-project-secrets admission policy allows exactly these. */
export const SDK_SECRET_KEYS = ['PLATFORM_URL', 'PLATFORM_SDK_TOKEN', 'PLATFORM_PROJECT_NAME', 'PLATFORM_ENVIRONMENT'] as const;

export function buildSdkSecret(namespace: string, projectId: string, env: { name: string; projectName: string }, token: string, url = platformSdkUrl()) {
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    type: 'Opaque',
    metadata: { name: SDK_SECRET_NAME, namespace, labels: labels(projectId, env.name) },
    data: {
      PLATFORM_URL: b64(url),
      PLATFORM_SDK_TOKEN: b64(token),
      PLATFORM_PROJECT_NAME: b64(env.projectName),
      PLATFORM_ENVIRONMENT: b64(env.name),
    },
  };
}

async function sdkRepo() {
  return (await getDb()).getRepository(SdkCredential);
}

/** The environment's active platform-managed token, if any. */
export async function findManagedSdkToken(projectId: string, environmentId: string): Promise<SdkCredential | null> {
  return (await sdkRepo()).findOne({ where: { projectId, environmentId, managed: true, status: 'active' }, order: { createdAt: 'DESC' } as any });
}

async function mintManagedSdkToken(projectId: string, env: EnvRef): Promise<SdkCredential> {
  const repo = await sdkRepo();
  return repo.save(repo.create({
    projectId,
    environmentId: env.id,
    managed: true,
    name: `cairn-sdk (${env.name})`.slice(0, 100),
    token: newSdkToken(),
    kind: 'server',
    status: 'active',
  }));
}

export interface SdkSecretResult { outcome: SecretOutcome; tokenId: string; minted: boolean }

/**
 * Make the environment's `cairn-sdk` Secret carry its managed token, minting one only when the
 * environment has no active managed token. Throws on Kubernetes errors (the minted token stays
 * and is written by the next deploy).
 */
export async function ensureEnvironmentSdkSecret(projectId: string, env: EnvRef, namespace = env.namespace, client?: EnvSecretApi): Promise<SdkSecretResult> {
  const api = client ?? (await coreApi());
  let credential = await findManagedSdkToken(projectId, env.id);
  const minted = !credential;
  if (!credential) credential = await mintManagedSdkToken(projectId, env);
  const outcome = await upsertSecret(api, buildSdkSecret(namespace, projectId, env, credential.token));
  return { outcome, tokenId: credential.id, minted };
}

/**
 * Revoke the environment's managed token(s), mint a new one and write it to the Secret. Running
 * pods keep the old value until they restart, and the old token stops working immediately.
 * Returns outcome `error` (with the token already rotated) when the namespace cannot be written,
 * e.g. before the first deploy created it.
 */
export async function rotateEnvironmentSdkSecret(projectId: string, env: EnvRef, namespace = env.namespace, client?: EnvSecretApi): Promise<{ outcome: SecretOutcome | 'error'; tokenId: string; error?: string }> {
  const repo = await sdkRepo();
  await repo.update({ projectId, environmentId: env.id, managed: true, status: 'active' } as any, { status: 'revoked' });
  const credential = await mintManagedSdkToken(projectId, env);
  try {
    const api = client ?? (await coreApi());
    const outcome = await upsertSecret(api, buildSdkSecret(namespace, projectId, env, credential.token));
    return { outcome, tokenId: credential.id };
  } catch (err) {
    return { outcome: 'error', tokenId: credential.id, error: describeError(err) };
  }
}

/** Revoke the environment's managed token and remove its Secret (environment removal). */
export async function revokeEnvironmentSdkSecret(projectId: string, env: Omit<EnvRef, 'projectName'>, namespace = env.namespace, client?: EnvSecretApi): Promise<{ revoked: number; secret: 'deleted' | 'absent' }> {
  const repo = await sdkRepo();
  const res = await repo.update({ projectId, environmentId: env.id, managed: true, status: 'active' } as any, { status: 'revoked' });
  const api = client ?? (await coreApi());
  const secret = await deleteSecretIfPresent(api, namespace, SDK_SECRET_NAME);
  return { revoked: res?.affected ?? 0, secret };
}

// ── cairn-registry ───────────────────────────────────────────────────────────

export interface RegistryCredentialInput { registryHost: string; username: string; token: string }

const HOST_RE = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[0-9]{1,5})?$/;

/** Validate and normalise an admin-entered credential; returns an error message when invalid. */
export function validateRegistryInput(body: any): { ok: true; value: RegistryCredentialInput } | { ok: false; error: string } {
  const rawHost = body?.registryHost === undefined || body?.registryHost === null || body?.registryHost === '' ? 'ghcr.io' : body.registryHost;
  if (typeof rawHost !== 'string') return { ok: false, error: 'registryHost must be a string' };
  const registryHost = rawHost.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (!HOST_RE.test(registryHost)) return { ok: false, error: 'registryHost must be a registry host such as ghcr.io or registry.example.com:5000' };
  const username = typeof body?.username === 'string' ? body.username.trim() : '';
  if (!username || username.length > 255 || /[\s:]/.test(username)) return { ok: false, error: 'username is required (no spaces or colons, at most 255 characters)' };
  const token = typeof body?.token === 'string' ? body.token.trim() : '';
  if (!token || token.length > 4096 || /\s/.test(token)) return { ok: false, error: 'token is required (a registry token with read access, e.g. a GitHub token with read:packages)' };
  return { ok: true, value: { registryHost, username, token } };
}

async function registryRepo() {
  return (await getDb()).getRepository(ProjectRegistryCredential);
}

/** Store (create or replace) the project's pull credential; the token is encrypted at rest. */
export async function saveRegistryCredential(projectId: string, input: RegistryCredentialInput, userId: string | null): Promise<ProjectRegistryCredential> {
  const repo = await registryRepo();
  const existing = await repo.findOne({ where: { projectId } });
  const row = existing ?? repo.create({ projectId });
  row.registryHost = input.registryHost;
  row.username = input.username;
  row.tokenEnc = encryptAppSecret(input.token);
  row.updatedBy = userId;
  return repo.save(row);
}

export async function loadRegistryCredential(projectId: string): Promise<RegistryCredentialInput | null> {
  const row = await (await registryRepo()).findOne({ where: { projectId } });
  if (!row) return null;
  return { registryHost: row.registryHost, username: row.username, token: decryptAppSecret(row.tokenEnc) };
}

/** The only shape routes may serialize: never the token. */
export function publicRegistryView(row: ProjectRegistryCredential | null) {
  if (!row) return { configured: false, secretName: REGISTRY_SECRET_NAME };
  return { configured: true, secretName: REGISTRY_SECRET_NAME, registryHost: row.registryHost, username: row.username, updatedAt: row.updatedAt };
}

export async function deleteRegistryCredential(projectId: string): Promise<boolean> {
  const res = await (await registryRepo()).delete({ projectId });
  return (res?.affected ?? 0) > 0;
}

export function buildRegistrySecret(namespace: string, projectId: string, envName: string, cred: RegistryCredentialInput) {
  const auth = Buffer.from(`${cred.username}:${cred.token}`).toString('base64');
  const config = { auths: { [cred.registryHost]: { username: cred.username, password: cred.token, auth } } };
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    type: 'kubernetes.io/dockerconfigjson',
    metadata: { name: REGISTRY_SECRET_NAME, namespace, labels: labels(projectId, envName) },
    data: { '.dockerconfigjson': b64(JSON.stringify(config)) },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Add (present) or remove the cairn-registry entry of the namespace's default ServiceAccount's
 * imagePullSecrets, leaving every other field and entry as it is. The ServiceAccount controller
 * creates `default` shortly after the namespace; a missing one is retried, then reported.
 */
export async function ensureServiceAccountPullSecret(namespace: string, present: boolean, client?: EnvSecretApi, retryDelaysMs: number[] = [500, 1500, 3000]): Promise<'added' | 'removed' | 'unchanged' | 'missing'> {
  const api = client ?? (await coreApi());
  let sa: any;
  for (let attempt = 0; ; attempt++) {
    try {
      sa = unwrap(await api.readNamespacedServiceAccount({ name: DEFAULT_SERVICE_ACCOUNT, namespace }));
      break;
    } catch (err) {
      if (statusCode(err) !== 404) throw err;
      if (!present) return 'unchanged';
      if (attempt >= retryDelaysMs.length) return 'missing';
      await sleep(retryDelaysMs[attempt]);
    }
  }
  const list: Array<{ name?: string }> = Array.isArray(sa?.imagePullSecrets) ? sa.imagePullSecrets : [];
  const has = list.some((s) => s?.name === REGISTRY_SECRET_NAME);
  if (present === has) return 'unchanged';
  const next = present ? [...list, { name: REGISTRY_SECRET_NAME }] : list.filter((s) => s?.name !== REGISTRY_SECRET_NAME);
  await api.replaceNamespacedServiceAccount({
    name: DEFAULT_SERVICE_ACCOUNT, namespace,
    body: { ...sa, imagePullSecrets: next },
  });
  return present ? 'added' : 'removed';
}

export type RegistryOutcome = SecretOutcome | 'deleted' | 'absent';

/** Write (or, with no credential, remove) the namespace's cairn-registry Secret and SA entry. */
export async function applyRegistrySecret(projectId: string, env: Omit<EnvRef, 'projectName'>, cred: RegistryCredentialInput | null, namespace = env.namespace, client?: EnvSecretApi, retryDelaysMs?: number[]): Promise<{ secret: RegistryOutcome; serviceAccount: string }> {
  const api = client ?? (await coreApi());
  if (!cred) {
    const serviceAccount = await ensureServiceAccountPullSecret(namespace, false, api, retryDelaysMs);
    const secret = await deleteSecretIfPresent(api, namespace, REGISTRY_SECRET_NAME);
    return { secret, serviceAccount };
  }
  const secret = await upsertSecret(api, buildRegistrySecret(namespace, projectId, env.name, cred));
  const serviceAccount = await ensureServiceAccountPullSecret(namespace, true, api, retryDelaysMs);
  return { secret, serviceAccount };
}

/**
 * Re-apply the registry Secret in every active environment namespace of the project (after the
 * credential is saved or deleted). Namespaces that do not exist yet (403/404: no deploy so far)
 * are skipped; the first deploy writes them.
 */
export async function syncProjectRegistrySecrets(projectId: string, client?: EnvSecretApi): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const ds = await getDb();
  const envs = await ds.getRepository(Environment).find({ where: { projectId, isActive: true } });
  let cred: RegistryCredentialInput | null;
  try {
    cred = await loadRegistryCredential(projectId);
  } catch (err) {
    console.warn(`[env-secrets] registry credential of project ${projectId} cannot be decrypted: ${describeError(err)}`);
    for (const env of envs) out[String(env.name)] = 'error';
    return out;
  }
  const api = client ?? (await coreApi().catch(() => undefined));
  for (const env of envs) {
    const name = String(env.name);
    if (!env.namespace || !api) { out[name] = 'skipped'; continue; }
    try {
      const r = await applyRegistrySecret(projectId, { id: env.id, name, namespace: env.namespace }, cred, env.namespace, api);
      out[name] = r.secret;
    } catch (err) {
      const code = statusCode(err);
      out[name] = code === 404 || code === 403 ? 'not-deployed' : 'error';
      if (out[name] === 'error') console.warn(`[env-secrets] registry Secret in ${env.namespace} not updated: ${describeError(err)}`);
    }
  }
  return out;
}

// ── deploy hook ──────────────────────────────────────────────────────────────

export interface EnvironmentSecretsReport {
  sdk?: SecretOutcome;
  registry?: RegistryOutcome;
  serviceAccount?: string;
  warnings: string[];
}

/**
 * Called by every deploy after the namespace baseline: write cairn-sdk and cairn-registry (or
 * remove a stale cairn-registry). Never throws; failures come back as warnings without values.
 */
export async function ensureEnvironmentSecrets(projectId: string, env: EnvRef, namespace = env.namespace, client?: EnvSecretApi): Promise<EnvironmentSecretsReport> {
  const report: EnvironmentSecretsReport = { warnings: [] };
  let api: EnvSecretApi | undefined = client;
  try {
    api = api ?? (await coreApi());
  } catch (err) {
    report.warnings.push(`Kubernetes client unavailable: ${describeError(err)}`);
    return report;
  }
  try {
    report.sdk = (await ensureEnvironmentSdkSecret(projectId, env, namespace, api)).outcome;
  } catch (err) {
    report.warnings.push(`${SDK_SECRET_NAME} Secret not written: ${describeError(err)}`);
  }
  try {
    const cred = await loadRegistryCredential(projectId);
    const r = await applyRegistrySecret(projectId, env, cred, namespace, api);
    report.registry = r.secret;
    report.serviceAccount = r.serviceAccount;
    if (cred && r.serviceAccount === 'missing') report.warnings.push(`default ServiceAccount not found in ${namespace}; ${REGISTRY_SECRET_NAME} not added to its imagePullSecrets`);
  } catch (err) {
    report.warnings.push(`${REGISTRY_SECRET_NAME} Secret not written: ${describeError(err)}`);
  }
  return report;
}
