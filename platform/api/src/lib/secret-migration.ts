/**
 * Moving an environment from hand-made Secrets to the ones Cairn manages (lib/env-secrets.ts):
 * a `ghcr-pull` style pull secret becomes a Cairn alias of cairn-registry under the same name
 * ("Also create as"), and an app secret holding PLATFORM_URL / PLATFORM_SDK_TOKEN gives way to
 * cairn-sdk.
 *
 * The API finds them from the workloads alone. Its RBAC cannot get or list Secrets other than
 * cairn-sdk / cairn-registry, and Kubernetes RBAC has no metadata-only read for Secrets (get
 * returns the values), so no grant is added: Deployments and StatefulSets (already listable in
 * project namespaces) show which Secret names pods use for imagePullSecrets, which keys they read
 * with secretKeyRef, and which they load whole with envFrom. A pull secret counts when the
 * workload's images are on the host of the project's stored credential; an SDK secret counts
 * when a secretKeyRef reads PLATFORM_SDK_TOKEN or PLATFORM_URL from it. Secrets loaded with
 * envFrom are listed as unverified: their key names are only visible to the operator-side
 * `platformctl secrets migrate`, which also replaces and deletes the old Secrets (the admission
 * policy keeps the API from touching Secrets it did not create). Nothing here reads a value.
 */
import { environmentNamespace, statusClients, templateRefs, type EnvRef } from './app-status';
import { REGISTRY_SECRET_NAME, SDK_SECRET_NAME } from './env-secrets';
import { CAIRN_ENV_SECRET } from './variable-overrides';

/** Keys whose presence marks a hand-made SDK secret. */
export const SDK_MARKER_KEYS = ['PLATFORM_SDK_TOKEN', 'PLATFORM_URL'];
/** Secrets Cairn writes; never findings (cairn-env holds the environment's variables, loaded with envFrom). */
const CAIRN_SECRETS = new Set([SDK_SECRET_NAME, REGISTRY_SECRET_NAME, CAIRN_ENV_SECRET, 'source-registry']);

export const MIGRATE_DRY_RUN = 'platformctl secrets migrate --dry-run';

/** Registry host of an image reference (docker.io when the first part is not a host). */
export function imageHost(image: string): string {
  const ref = String(image || '').trim().toLowerCase();
  const slash = ref.indexOf('/');
  if (slash < 0) return 'docker.io';
  const first = ref.slice(0, slash);
  if (first.includes('.') || first.includes(':') || first === 'localhost') {
    return first === 'index.docker.io' || first === 'registry-1.docker.io' ? 'docker.io' : first;
  }
  return 'docker.io';
}

export interface WorkloadInput { kind: string; name: string; spec: any }

export interface PullFinding {
  kind: 'registry';
  secret: string;
  workloads: string[];
  hosts: string[];
  /** adopt: offer "Also create as"; listed: already an alias name (the old Secret may still need replacing); no-credential: save a credential first. */
  status: 'adopt' | 'listed' | 'no-credential';
  replacement: string;
}

export interface SdkFinding {
  kind: 'sdk';
  secret: string;
  keys: string[];
  workloads: string[];
  /** Manifest lines to change, for the user to make in their repository. */
  manifest: string[];
  replacement: string;
}

export interface MigrationDetection {
  items: Array<PullFinding | SdkFinding>;
  /** Non-Cairn Secrets loaded whole with envFrom: their keys are unknown to the API. */
  unverified: Array<{ secret: string; workloads: string[] }>;
}

const uniq = (xs: string[]) => [...new Set(xs)].sort();
/** Lookup by Secret name for one call (no prototype, so any name is a plain key). */
const table = <T>(): Record<string, T> => Object.create(null);
const sorted = <T>(t: Record<string, T>): Array<[string, T]> => Object.keys(t).sort().map((k) => [k, t[k]]);

/** Pure classification of workload pod templates. */
export function detectFromWorkloads(workloads: WorkloadInput[], opts: { registryHost: string | null; aliases: string[] }): MigrationDetection {
  const host = opts.registryHost ? opts.registryHost.toLowerCase() : null;
  const pull = table<{ workloads: string[]; hosts: string[] }>();
  const sdk = table<{ keys: string[]; workloads: string[]; manifest: string[] }>();
  const envFrom = table<string[]>();
  for (const w of workloads) {
    const id = `${w.kind}/${w.name}`;
    const spec = w.spec || {};
    const images = [...(spec.initContainers || []), ...(spec.containers || [])].map((c: any) => imageHost(c?.image || ''));
    for (const p of spec.imagePullSecrets || []) {
      const name = p?.name;
      if (!name || CAIRN_SECRETS.has(name)) continue;
      if (host && !images.includes(host)) continue; // a pull secret for another registry
      const e = pull[name] || { workloads: [], hosts: [] };
      e.workloads.push(id);
      e.hosts.push(...(host ? [host] : images));
      pull[name] = e;
    }
    for (const c of templateRefs(spec).containers) {
      for (const r of c.refs) {
        if (r.kind !== 'Secret' || CAIRN_SECRETS.has(r.name)) continue;
        if (r.via === 'env' && SDK_MARKER_KEYS.includes(r.keys[0])) {
          const e = sdk[r.name] || { keys: [], workloads: [], manifest: [] };
          e.keys.push(r.keys[0]);
          e.workloads.push(id);
          e.manifest.push(`${id}, container ${c.name}: secretKeyRef { name: ${r.name}, key: ${r.keys[0]} } -> { name: ${SDK_SECRET_NAME}, key: ${r.keys[0]} }, or load all of ${SDK_SECRET_NAME} with envFrom: [{ secretRef: { name: ${SDK_SECRET_NAME} } }]`);
          sdk[r.name] = e;
        } else if (r.via === 'envFrom') {
          envFrom[r.name] = [...(envFrom[r.name] || []), id];
        }
      }
    }
  }
  const aliases = new Set(opts.aliases);
  const items: Array<PullFinding | SdkFinding> = [];
  for (const [secret, e] of sorted(pull)) {
    items.push({
      kind: 'registry', secret, workloads: uniq(e.workloads), hosts: uniq(e.hosts),
      status: !host ? 'no-credential' : aliases.has(secret) ? 'listed' : 'adopt',
      replacement: `${REGISTRY_SECRET_NAME} under the name ${secret}`,
    });
  }
  for (const [secret, e] of sorted(sdk)) {
    // envFrom of the same Secret elsewhere: the whole Secret should go to cairn-sdk there too.
    for (const w of envFrom[secret] || []) e.manifest.push(`${w}: envFrom secretRef ${secret} -> ${SDK_SECRET_NAME} (keep ${secret} too if it holds other keys)`);
    items.push({ kind: 'sdk', secret, keys: uniq(e.keys), workloads: uniq([...e.workloads, ...(envFrom[secret] || [])]), manifest: uniq(e.manifest), replacement: SDK_SECRET_NAME });
  }
  const unverified = sorted(envFrom).filter(([s]) => !sdk[s] && !pull[s])
    .map(([secret, ws]) => ({ secret, workloads: uniq(ws) }));
  return { items, unverified };
}

type Clients = ReturnType<typeof statusClients>;
const body = (r: any) => r?.body || r;

/** Read the environment's Deployments and StatefulSets and classify their Secret references. */
export interface EnvironmentMigration extends MigrationDetection {
  namespace: string;
  deployed: boolean;
  registryHost: string | null;
  /** The operator-side command that checks key names and replaces or deletes the old Secrets. */
  command: string;
}

export async function environmentSecretMigration(env: EnvRef, opts: { registryHost: string | null; aliases: string[] }, c: Clients = statusClients()): Promise<EnvironmentMigration> {
  const namespace = await environmentNamespace(env, c);
  const command = `${MIGRATE_DRY_RUN} --namespace ${namespace || env.namespace}`;
  if (!namespace) return { namespace: env.namespace, deployed: false, registryHost: opts.registryHost, items: [], unverified: [], command };
  const [deployments, statefulSets] = await Promise.all([
    c.apps.listNamespacedDeployment({ namespace }).then((r: any) => body(r).items || []),
    c.apps.listNamespacedStatefulSet({ namespace }).then((r: any) => body(r).items || []).catch(() => []),
  ]);
  const workloads: WorkloadInput[] = [
    ...deployments.map((d: any) => ({ kind: 'Deployment', name: d.metadata?.name, spec: d.spec?.template?.spec })),
    ...statefulSets.map((s: any) => ({ kind: 'StatefulSet', name: s.metadata?.name, spec: s.spec?.template?.spec })),
  ];
  return { namespace, deployed: true, registryHost: opts.registryHost, ...detectFromWorkloads(workloads, opts), command };
}
