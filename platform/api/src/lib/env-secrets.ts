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
 *  - `cairn-env` (Opaque): the environment's Cairn variables, plain and secret, after the same
 *    shared/environment precedence as GET /sdk/config, so apps can read them from the process
 *    environment. Names that are not valid environment variable names are skipped and reported.
 *    Written on each deploy and (debounced) after each variable change; Cairn-generated workloads
 *    load it with envFrom before cairn-sdk and roll when its content checksum changes.
 *  - registry aliases: the same dockerconfigjson under the extra names the project lists
 *    (`extraSecretNames`, e.g. `ghcr-pull`), for manifests that name their own imagePullSecrets.
 *    A pod that sets imagePullSecrets does not get the ServiceAccount's, so without a Secret of that
 *    name the image pull fails. Aliases carry the label `platform.io/registry-alias: "true"`; the API
 *    never overwrites or deletes a Secret of that name that it did not create (admission policy).
 *
 * Secret values are never logged. RBAC (platform-namespace-baseline, bound only in project
 * namespaces) grants get/update/delete on these two names and create on Secrets, and the
 * platform-project-secrets / platform-project-serviceaccounts admission policies confine what
 * the API may write (see platform-api-rbac.yaml).
 */
import { createHash, randomBytes } from 'crypto';
import { getDb } from '../config/database';
import { Environment } from '../entities/Environment';
import { SdkCredential } from '../entities/SdkCredential';
import { ProjectRegistryCredential } from '../entities/ProjectRegistryCredential';
import { loadKubeConfig } from './kube-config';
import { decryptAppSecret, encryptAppSecret } from './git-app-store';
import { ProjectConfig } from '../entities/ProjectConfig';
import { Secret } from '../entities/Secret';
import { decryptValue } from './secrets-encryption';
import { rowsInScope } from './env-scope';

export const SDK_SECRET_NAME = 'cairn-sdk';
export const REGISTRY_SECRET_NAME = 'cairn-registry';
export const ENV_SECRET_NAME = 'cairn-env';
/** Pod-template annotation of Cairn-generated workloads: the cairn-env content they started with. */
export const ENV_CHECKSUM_ANNOTATION = 'platform.io/cairn-env-sha256';
/** Annotation on cairn-env: when its content last changed (the Secret is only rewritten then). */
export const ENV_UPDATED_ANNOTATION = 'platform.io/cairn-env-updated-at';
export const DEFAULT_SERVICE_ACCOUNT = 'default';
/** Label that marks a Secret as a Cairn-written copy of the registry credential under another name. */
export const REGISTRY_ALIAS_LABEL = 'platform.io/registry-alias';
/** Most extra names a project may list. */
export const MAX_REGISTRY_ALIASES = 5;
/** Names the API writes for other purposes; never usable as an alias. */
const RESERVED_SECRET_NAMES = new Set(['cairn-sdk', 'cairn-registry', 'cairn-env', 'source-registry']);
/** In-cluster API address; the namespace baseline allows egress to platform-api:3000. */
export const DEFAULT_PLATFORM_SDK_URL = 'http://platform-api.platform.svc.cluster.local:3000';

/** The Kubernetes calls this module makes (CoreV1Api subset; tests pass a fake). */
export interface EnvSecretApi {
  readNamespacedSecret(p: { name: string; namespace: string }): Promise<any>;
  createNamespacedSecret(p: { namespace: string; body: any }): Promise<any>;
  replaceNamespacedSecret(p: { name: string; namespace: string; body: any }): Promise<any>;
  deleteNamespacedSecret(p: { name: string; namespace: string; body?: any }): Promise<any>;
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

/** Revoke the environment's managed token and remove its cairn-sdk and cairn-env Secrets (environment removal). */
export async function revokeEnvironmentSdkSecret(projectId: string, env: Omit<EnvRef, 'projectName'>, namespace = env.namespace, client?: EnvSecretApi): Promise<{ revoked: number; secret: 'deleted' | 'absent' }> {
  const repo = await sdkRepo();
  const res = await repo.update({ projectId, environmentId: env.id, managed: true, status: 'active' } as any, { status: 'revoked' });
  const api = client ?? (await coreApi());
  const secret = await deleteSecretIfPresent(api, namespace, SDK_SECRET_NAME);
  await deleteSecretIfPresent(api, namespace, ENV_SECRET_NAME);
  return { revoked: res?.affected ?? 0, secret };
}

// ── cairn-env ────────────────────────────────────────────────────────────────

/** Names a process environment can carry everywhere (POSIX shells, every runtime). */
export const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * True when a value is one of the platform's own secrets. project-db-ensure copies e.g. the
 * shared REDIS_PASSWORD into project secrets, so these are filtered by value, not key.
 */
export function isPlatformSecretValue(value: unknown): boolean {
  if (typeof value !== 'string' || value.length < 4) return false;
  const platformValues = [
    process.env.POSTGRES_PASSWORD,
    process.env.REDIS_PASSWORD,
    process.env.MONGODB_URI,
    process.env.MONGO_URI,
    process.env.JWT_SECRET,
    process.env.SECRETS_ENCRYPTION_KEY,
  ].filter((v): v is string => !!v && v.length >= 4);
  return platformValues.includes(value);
}

export interface EnvValues {
  /** Name → value: what platform.config() serves for this environment. */
  values: Record<string, string>;
  /** Names left out because they are not valid environment variable names. */
  skipped: string[];
}

/**
 * The environment's Cairn variables with the precedence of GET /sdk/config: shared rows, then
 * name-keyed, then id-keyed rows; secrets after plain values. Legacy masked plain rows (which the
 * SDK serves as '***') and platform-owned values are left out.
 */
export async function environmentEnvValues(projectId: string, env: { id: string; name: string }): Promise<EnvValues> {
  const ds = await getDb();
  const scope = { keys: Array.from(new Set([env.name, env.id].filter(Boolean))), environmentId: env.id };
  const merged: Record<string, string> = Object.create(null);
  const configs = await ds.getRepository(ProjectConfig).find({ where: { projectId } });
  for (const c of rowsInScope(configs || [], scope)) {
    if (c.isSecret) { delete merged[c.key]; continue; }
    if (typeof c.value === 'string') merged[c.key] = c.value;
  }
  const masterKey = process.env.SECRETS_ENCRYPTION_KEY;
  if (masterKey) {
    const secrets = await ds.getRepository(Secret).find({ where: { projectId, isActive: true } });
    for (const s of rowsInScope(secrets || [], scope)) {
      try {
        const value = decryptValue(s.encryptedValue, masterKey);
        if (!isPlatformSecretValue(value)) merged[s.key] = value;
      } catch { /* undecryptable rows are not served by /sdk/config either */ }
    }
  }
  const values: Record<string, string> = {};
  const skipped: string[] = [];
  for (const key of Object.keys(merged).sort()) {
    if (ENV_VAR_NAME_RE.test(key)) values[key] = merged[key];
    else skipped.push(key);
  }
  return { values, skipped };
}

/** sha256 of the Secret content (sorted name=value pairs): changes exactly when the content does. */
export function envChecksum(values: Record<string, string>): string {
  const h = createHash('sha256');
  for (const key of Object.keys(values).sort()) h.update(`${key}=${values[key]}\0`);
  return h.digest('hex');
}

export function buildEnvSecret(namespace: string, projectId: string, envName: string, values: Record<string, string>, updatedAt = new Date().toISOString()) {
  const data: Record<string, string> = {};
  for (const [k, v] of Object.entries(values)) data[k] = b64(v);
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    type: 'Opaque',
    metadata: { name: ENV_SECRET_NAME, namespace, labels: labels(projectId, envName), annotations: { [ENV_CHECKSUM_ANNOTATION]: envChecksum(values), [ENV_UPDATED_ANNOTATION]: updatedAt } },
    data,
  };
}

export interface EnvSecretResult { outcome: SecretOutcome; checksum: string; skipped: string[]; keys: number }

/** Attempts at writing cairn-env when another writer changed it in between (HTTP 409). */
export const ENV_WRITE_ATTEMPTS = 5;

/**
 * Write the environment's cairn-env Secret. Throws on Kubernetes errors; never logs values.
 *
 * Several writers can run at once: deploys, the debounced sync after a variable change, other API
 * replicas. A writer that read the variables earlier must never replace a Secret written from a
 * newer read, so each attempt
 *   1. reads the Secret (and its resourceVersion),
 *   2. then reads the variables from the database,
 *   3. then creates the Secret, or replaces it with that resourceVersion as a precondition.
 * Kubernetes refuses a create or replace with 409 when another writer got there first; the attempt
 * then starts again from step 1. A successful write therefore always carries variables read after
 * the version it replaced, so the newest content wins whatever order the writers run in.
 */
export async function ensureEnvironmentEnvSecret(projectId: string, env: { id: string; name: string }, namespace: string, client?: EnvSecretApi): Promise<EnvSecretResult> {
  const api = client ?? (await coreApi());
  let lastErr: unknown;
  for (let attempt = 0; attempt < ENV_WRITE_ATTEMPTS; attempt++) {
    let current: any = null;
    try {
      current = unwrap(await api.readNamespacedSecret({ name: ENV_SECRET_NAME, namespace }));
    } catch (err) {
      if (statusCode(err) !== 404) throw err;
    }
    const { values, skipped } = await environmentEnvValues(projectId, env);
    const body = buildEnvSecret(namespace, projectId, env.name, values);
    const result = (outcome: SecretOutcome): EnvSecretResult =>
      ({ outcome, checksum: body.metadata.annotations[ENV_CHECKSUM_ANNOTATION], skipped, keys: Object.keys(values).length });
    try {
      if (!current) {
        await api.createNamespacedSecret({ namespace, body });
        return result('created');
      }
      const sameLabels = Object.entries(body.metadata.labels as Record<string, string>)
        .every(([k, v]) => current?.metadata?.labels?.[k] === v);
      if (current.type === body.type && sameData(current.data, body.data) && sameLabels) return result('unchanged');
      if (current.type && current.type !== body.type) {
        // The type of a Secret is immutable: delete this version (precondition) and create.
        await api.deleteNamespacedSecret({ name: ENV_SECRET_NAME, namespace, body: { preconditions: { resourceVersion: current.metadata?.resourceVersion } } });
        await api.createNamespacedSecret({ namespace, body });
        return result('updated');
      }
      await api.replaceNamespacedSecret({
        name: ENV_SECRET_NAME, namespace,
        body: { ...body, metadata: { ...body.metadata, resourceVersion: current.metadata?.resourceVersion } },
      });
      return result('updated');
    } catch (err) {
      if (statusCode(err) !== 409) throw err;
      lastErr = err; // another writer changed cairn-env since step 1: read both again
    }
  }
  throw lastErr;
}

/** The checksum of the namespace's cairn-env Secret, or '' when there is none (yet). */
export async function readEnvSecretState(namespace: string, client?: EnvSecretApi): Promise<{ exists: boolean; checksum: string; keys: string[] }> {
  try {
    const api = client ?? (await coreApi());
    const s = unwrap(await api.readNamespacedSecret({ name: ENV_SECRET_NAME, namespace }));
    // Key names only; values are dropped here.
    return { exists: true, checksum: String(s?.metadata?.annotations?.[ENV_CHECKSUM_ANNOTATION] || ''), keys: Object.keys(s?.data || {}).sort() };
  } catch {
    return { exists: false, checksum: '', keys: [] };
  }
}

export async function deleteEnvironmentEnvSecret(namespace: string, client?: EnvSecretApi): Promise<'deleted' | 'absent'> {
  const api = client ?? (await coreApi());
  return deleteSecretIfPresent(api, namespace, ENV_SECRET_NAME);
}

/** The Deployment calls rolling needs (AppsV1Api subset; tests pass a fake). */
export interface WorkloadApi {
  listNamespacedDeployment(p: { namespace: string }): Promise<any>;
  replaceNamespacedDeployment(p: { name: string; namespace: string; body: any }): Promise<any>;
}

async function appsApi(): Promise<WorkloadApi> {
  const k8s = await import('@kubernetes/client-node');
  const kc = new k8s.KubeConfig();
  loadKubeConfig(kc);
  return kc.makeApiClient(k8s.AppsV1Api) as unknown as WorkloadApi;
}

/**
 * Roll the Cairn-generated Deployments of a namespace (source builds, previews: they carry the
 * checksum annotation on their pod template) whose checksum differs. Workloads from your own
 * manifests have no annotation and are never touched: they need a restart to pick up changes.
 */
export async function rollGeneratedWorkloads(namespace: string, checksum: string, client?: WorkloadApi): Promise<string[]> {
  const api = client ?? (await appsApi());
  const items = unwrap(await api.listNamespacedDeployment({ namespace }))?.items || [];
  const rolled: string[] = [];
  for (const d of items) {
    const annotations = d?.spec?.template?.metadata?.annotations;
    if (!annotations || !(ENV_CHECKSUM_ANNOTATION in annotations) || annotations[ENV_CHECKSUM_ANNOTATION] === checksum) continue;
    const body = JSON.parse(JSON.stringify(d));
    body.spec.template.metadata.annotations[ENV_CHECKSUM_ANNOTATION] = checksum;
    await api.replaceNamespacedDeployment({ name: d.metadata.name, namespace, body });
    rolled.push(d.metadata.name);
  }
  return rolled;
}

/**
 * After a variable change: rewrite cairn-env in every active environment namespace of the project
 * and roll its Cairn-generated workloads when the content changed. Namespaces that cannot be
 * written yet (403/404) are skipped; the next deploy writes them. Never throws, never logs values.
 */
export async function syncProjectEnvSecrets(projectId: string, client?: EnvSecretApi, workloads?: WorkloadApi): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const ds = await getDb();
  const envs = await ds.getRepository(Environment).find({ where: { projectId, isActive: true } });
  for (const env of envs) {
    const name = String(env.name);
    if (!env.namespace) { out[name] = 'skipped'; continue; }
    try {
      const r = await ensureEnvironmentEnvSecret(projectId, { id: env.id, name }, env.namespace, client);
      out[name] = r.outcome;
      if (r.outcome !== 'unchanged') {
        try { await rollGeneratedWorkloads(env.namespace, r.checksum, workloads); }
        catch (err) { console.warn(`[env-secrets] workloads in ${env.namespace} not rolled: ${describeError(err)}`); }
      }
    } catch (err) {
      const code = statusCode(err);
      out[name] = code === 404 || code === 403 ? 'not-deployed' : 'error';
      if (out[name] === 'error') console.warn(`[env-secrets] ${ENV_SECRET_NAME} in ${env.namespace} not updated: ${describeError(err)}`);
    }
  }
  return out;
}

/**
 * Process-local debounce timers, one per project. This is a latency optimisation only: it folds
 * several variable writes on this replica into one sync. Correctness does not depend on it. Other
 * replicas, deploys and overlapping syncs can write cairn-env at the same time, and
 * ensureEnvironmentEnvSecret orders them with the Secret's resourceVersion and a fresh read of the
 * variables, so an older read never replaces newer content.
 */
const pendingEnvSync = new Map<string, ReturnType<typeof setTimeout>>();
export const ENV_SYNC_DEBOUNCE_MS = 2000;

/** Debounced syncProjectEnvSecrets after a variable write: several writes in a row sync once. */
export function requestEnvSecretSync(projectId: string, delayMs = ENV_SYNC_DEBOUNCE_MS, sync: (projectId: string) => Promise<unknown> = syncProjectEnvSecrets): void {
  // Off in unit tests (tests/setup-host-paths.ts), where no cluster exists.
  if (!projectId || process.env.CAIRN_ENV_SECRET_SYNC === 'off') return;
  const prev = pendingEnvSync.get(projectId);
  if (prev) clearTimeout(prev);
  const t = setTimeout(() => {
    pendingEnvSync.delete(projectId);
    sync(projectId).catch((err) => console.warn(`[env-secrets] ${ENV_SECRET_NAME} sync failed: ${describeError(err)}`));
  }, delayMs);
  (t as any).unref?.();
  pendingEnvSync.set(projectId, t);
}

// ── cairn-registry ───────────────────────────────────────────────────────────

export interface RegistryCredentialInput {
  registryHost: string;
  username: string;
  token: string;
  /** Extra Secret names to write the same credential under (undefined on input: keep the stored list). */
  extraSecretNames?: string[];
}

const SECRET_NAME_RE = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;

/** Parse `extraSecretNames` (a list, or a comma/space separated string); returns an error message when invalid. */
export function parseExtraSecretNames(raw: unknown): { ok: true; value: string[] | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null || raw === '') return { ok: true, value: [] };
  const list = typeof raw === 'string' ? raw.split(/[\s,]+/) : Array.isArray(raw) ? raw : null;
  if (!list || list.some((n) => typeof n !== 'string')) return { ok: false, error: 'extraSecretNames must be a list of Secret names' };
  const names = Array.from(new Set((list as string[]).map((n) => n.trim()).filter(Boolean)));
  if (names.length > MAX_REGISTRY_ALIASES) return { ok: false, error: `extraSecretNames may list at most ${MAX_REGISTRY_ALIASES} names` };
  for (const n of names) {
    if (!SECRET_NAME_RE.test(n)) return { ok: false, error: `${JSON.stringify(n.slice(0, 64))} is not a valid Secret name (lowercase letters, digits, '-' and '.')` };
    if (RESERVED_SECRET_NAMES.has(n)) return { ok: false, error: `${n} is written by Cairn already and cannot be an extra name` };
  }
  return { ok: true, value: names };
}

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
  const extra = parseExtraSecretNames(body?.extraSecretNames);
  if (extra.ok === false) return { ok: false, error: extra.error };
  return { ok: true, value: { registryHost, username, token, ...(extra.value !== undefined ? { extraSecretNames: extra.value } : {}) } };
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
  if (input.extraSecretNames !== undefined) row.extraSecretNames = input.extraSecretNames.length ? input.extraSecretNames : null;
  else if (!existing) row.extraSecretNames = null;
  row.updatedBy = userId;
  return repo.save(row);
}

export async function loadRegistryCredential(projectId: string): Promise<RegistryCredentialInput | null> {
  const row = await (await registryRepo()).findOne({ where: { projectId } });
  if (!row) return null;
  return { registryHost: row.registryHost, username: row.username, token: decryptAppSecret(row.tokenEnc), extraSecretNames: storedAliases(row) };
}

/** The extra names stored on a credential row (none for a missing row). */
export function storedAliases(row: { extraSecretNames?: string[] | null } | null | undefined): string[] {
  const list = row?.extraSecretNames;
  return Array.isArray(list) ? list.filter((n) => typeof n === 'string' && n.length > 0) : [];
}

/** The only shape routes may serialize: never the token. */
export function publicRegistryView(row: ProjectRegistryCredential | null) {
  if (!row) return { configured: false, secretName: REGISTRY_SECRET_NAME, extraSecretNames: [] as string[] };
  return { configured: true, secretName: REGISTRY_SECRET_NAME, extraSecretNames: storedAliases(row), registryHost: row.registryHost, username: row.username, updatedAt: row.updatedAt };
}

export async function deleteRegistryCredential(projectId: string): Promise<boolean> {
  const res = await (await registryRepo()).delete({ projectId });
  return (res?.affected ?? 0) > 0;
}

export function buildRegistrySecret(namespace: string, projectId: string, envName: string, cred: RegistryCredentialInput, name = REGISTRY_SECRET_NAME) {
  const auth = Buffer.from(`${cred.username}:${cred.token}`).toString('base64');
  const config = { auths: { [cred.registryHost]: { username: cred.username, password: cred.token, auth } } };
  const secretLabels: Record<string, string> = name === REGISTRY_SECRET_NAME
    ? labels(projectId, envName)
    : { ...labels(projectId, envName), [REGISTRY_ALIAS_LABEL]: 'true' };
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    type: 'kubernetes.io/dockerconfigjson',
    metadata: { name, namespace, labels: secretLabels },
    data: { '.dockerconfigjson': b64(JSON.stringify(config)) },
  };
}

/**
 * Outcome of one alias: `conflict` means a Secret of that name exists that Cairn did not create
 * (it is left alone), or the cluster's RBAC predates registry aliases; `kept` means a Secret that
 * Cairn did not create was not deleted.
 */
export type AliasOutcome = 'created' | 'updated' | 'conflict' | 'deleted' | 'absent' | 'kept';

const refused = (err: any) => { const c = statusCode(err); return c === 403 || c === 422; };

/**
 * Write an alias without reading it first: the API has no read access to arbitrary Secret names
 * in project namespaces. Create; if the name exists, replace it unconditionally. The
 * platform-project-secrets admission policy refuses the replace unless the existing Secret carries
 * the alias label, so a user's own Secret of that name is never overwritten.
 */
async function writeAlias(api: EnvSecretApi, body: any): Promise<AliasOutcome> {
  const { name, namespace } = body.metadata;
  try {
    await api.createNamespacedSecret({ namespace, body });
    return 'created';
  } catch (err) {
    if (statusCode(err) !== 409) {
      if (refused(err)) return 'conflict';
      throw err;
    }
  }
  try {
    await api.replaceNamespacedSecret({ name, namespace, body });
    return 'updated';
  } catch (err) {
    if (refused(err)) return 'conflict';
    throw err;
  }
}

async function deleteAlias(api: EnvSecretApi, namespace: string, name: string): Promise<AliasOutcome> {
  try {
    await api.deleteNamespacedSecret({ name, namespace });
    return 'deleted';
  } catch (err) {
    if (statusCode(err) === 404) return 'absent';
    if (refused(err)) return 'kept'; // not a Cairn alias: never ours to delete
    throw err;
  }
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

export interface RegistryApplyResult { secret: RegistryOutcome; serviceAccount: string; aliases?: Record<string, AliasOutcome> }

/**
 * Write (or, with no credential, remove) the namespace's cairn-registry Secret and SA entry, plus
 * the credential's extra names. `removeAliases` are names dropped from the list (or, with no
 * credential, the names it had): their Cairn-written copies are deleted.
 */
export async function applyRegistrySecret(projectId: string, env: Omit<EnvRef, 'projectName'>, cred: RegistryCredentialInput | null, namespace = env.namespace, client?: EnvSecretApi, retryDelaysMs?: number[], removeAliases: string[] = []): Promise<RegistryApplyResult> {
  const api = client ?? (await coreApi());
  const keep = new Set(cred?.extraSecretNames || []);
  const aliases: Record<string, AliasOutcome> = {};
  for (const name of removeAliases) {
    if (!keep.has(name) && !RESERVED_SECRET_NAMES.has(name)) aliases[name] = await deleteAlias(api, namespace, name);
  }
  const result = (secret: RegistryOutcome, serviceAccount: string): RegistryApplyResult =>
    (Object.keys(aliases).length ? { secret, serviceAccount, aliases } : { secret, serviceAccount });
  if (!cred) {
    const serviceAccount = await ensureServiceAccountPullSecret(namespace, false, api, retryDelaysMs);
    const secret = await deleteSecretIfPresent(api, namespace, REGISTRY_SECRET_NAME);
    return result(secret, serviceAccount);
  }
  const secret = await upsertSecret(api, buildRegistrySecret(namespace, projectId, env.name, cred));
  const serviceAccount = await ensureServiceAccountPullSecret(namespace, true, api, retryDelaysMs);
  for (const name of keep) {
    if (!RESERVED_SECRET_NAMES.has(name)) aliases[name] = await writeAlias(api, buildRegistrySecret(namespace, projectId, env.name, cred, name));
  }
  return result(secret, serviceAccount);
}

/**
 * Re-apply the registry Secret in every active environment namespace of the project (after the
 * credential is saved or deleted). A namespace that cannot be written (403/404: its baseline is
 * not applied yet) is reported as `not-deployed`; callers apply the baseline and retry
 * (lib/environment-baselines.ts). `removeAliases`: extra names to delete (see applyRegistrySecret).
 * Alias outcomes `conflict` / `kept` are added to `aliasIssues` by environment name.
 */
export async function syncProjectRegistrySecrets(projectId: string, client?: EnvSecretApi, removeAliases: string[] = [], aliasIssues?: Record<string, Record<string, AliasOutcome>>): Promise<Record<string, string>> {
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
      const r = await applyRegistrySecret(projectId, { id: env.id, name, namespace: env.namespace }, cred, env.namespace, api, undefined, removeAliases);
      out[name] = r.secret;
      const issues = Object.fromEntries(Object.entries(r.aliases || {}).filter(([, v]) => v === 'conflict' || v === 'kept'));
      if (aliasIssues && Object.keys(issues).length) aliasIssues[name] = issues;
    } catch (err) {
      const code = statusCode(err);
      out[name] = code === 404 || code === 403 ? 'not-deployed' : 'error';
      if (out[name] === 'error') console.warn(`[env-secrets] registry Secret in ${env.namespace} not updated: ${describeError(err)}`);
    }
  }
  return out;
}

// ── drift check ──────────────────────────────────────────────────────────────

/** True when the Secret is missing or its type, data or labels differ from what Cairn writes (upsertSecret's test). */
function secretDiffers(current: any, body: any): boolean {
  if (!current) return true;
  const sameLabels = Object.entries(body.metadata.labels as Record<string, string>)
    .every(([k, v]) => current?.metadata?.labels?.[k] === v);
  return current.type !== body.type || !sameData(current.data, body.data) || !sameLabels;
}

/**
 * Which of the environment's Secrets (cairn-sdk, cairn-env, cairn-registry) are missing or differ
 * from what Cairn would write now: a variable change whose debounced cairn-env sync failed, a
 * Secret deleted by hand, a registry credential saved while the namespace could not be written.
 * Reads only those three named Secrets (the API's RBAC allows nothing else). Never writes, never
 * mints a token (no managed token yet counts as cairn-sdk out of date), never returns values.
 * Throws when a Secret cannot be read for another reason than 404.
 */
export async function environmentSecretsDrift(projectId: string, env: EnvRef, namespace = env.namespace, client?: EnvSecretApi): Promise<string[]> {
  const api = client ?? (await coreApi());
  const read = async (name: string) => {
    try {
      return unwrap(await api.readNamespacedSecret({ name, namespace }));
    } catch (err) {
      if (statusCode(err) === 404) return null;
      throw err;
    }
  };
  const stale: string[] = [];
  const credential = await findManagedSdkToken(projectId, env.id);
  const sdk = await read(SDK_SECRET_NAME);
  if (!credential || secretDiffers(sdk, buildSdkSecret(namespace, projectId, env, credential.token))) stale.push(SDK_SECRET_NAME);
  const { values } = await environmentEnvValues(projectId, env);
  if (secretDiffers(await read(ENV_SECRET_NAME), buildEnvSecret(namespace, projectId, env.name, values))) stale.push(ENV_SECRET_NAME);
  const cred = await loadRegistryCredential(projectId);
  const registry = await read(REGISTRY_SECRET_NAME);
  if (cred ? secretDiffers(registry, buildRegistrySecret(namespace, projectId, env.name, cred)) : !!registry) stale.push(REGISTRY_SECRET_NAME);
  return stale;
}

// ── deploy hook ──────────────────────────────────────────────────────────────

export interface EnvironmentSecretsReport {
  sdk?: SecretOutcome;
  env?: SecretOutcome;
  /** Checksum of the cairn-env content written (to roll Cairn-generated workloads after a change). */
  envChecksum?: string;
  /** Variable names left out of cairn-env (not valid environment variable names). */
  envSkipped?: string[];
  registry?: RegistryOutcome;
  serviceAccount?: string;
  warnings: string[];
}

/**
 * Called by every deploy after the namespace baseline: write cairn-sdk, cairn-env and
 * cairn-registry (or remove a stale cairn-registry). Never throws; failures come back as
 * warnings without values.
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
    const r = await ensureEnvironmentEnvSecret(projectId, env, namespace, api);
    report.env = r.outcome;
    report.envChecksum = r.checksum;
    if (r.skipped.length) {
      report.envSkipped = r.skipped;
      report.warnings.push(`${r.skipped.length} variable name(s) are not valid environment variable names and were left out of ${ENV_SECRET_NAME}: ${r.skipped.join(', ')}`);
    }
  } catch (err) {
    report.warnings.push(`${ENV_SECRET_NAME} Secret not written: ${describeError(err)}`);
  }
  try {
    const cred = await loadRegistryCredential(projectId);
    const r = await applyRegistrySecret(projectId, env, cred, namespace, api);
    report.registry = r.secret;
    report.serviceAccount = r.serviceAccount;
    if (cred && r.serviceAccount === 'missing') report.warnings.push(`default ServiceAccount not found in ${namespace}; ${REGISTRY_SECRET_NAME} not added to its imagePullSecrets`);
    for (const [alias, outcome] of Object.entries(r.aliases || {})) {
      if (outcome === 'conflict') report.warnings.push(`Secret ${alias} in ${namespace} exists and was not created by Cairn; the registry credential was not written under that name`);
    }
  } catch (err) {
    report.warnings.push(`${REGISTRY_SECRET_NAME} Secret not written: ${describeError(err)}`);
  }
  return report;
}
