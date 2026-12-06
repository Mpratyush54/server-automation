import { getDb } from '../config/database';
import { Environment } from '../entities/Environment';
import { Project } from '../entities/Project';
import { loadKubeConfig } from './kube-config';
import { withTimeout } from './with-timeout';

/**
 * Ingress host clashes between environments and projects.
 *
 * Two Ingresses that claim the same host are refused by the ingress-nginx admission webhook
 * ("host ... is already defined in ingress ..."), so Argo CD cannot finish the sync and a deploy
 * used to wait the full 3 minutes and then report "ArgoCD sync timed out". Deploys now check the
 * host first, against
 *  - the domains of every other active environment in Cairn's database, and
 *  - the Ingresses in the other environments' namespaces (the API can list Ingresses in project
 *    namespaces only; hosts claimed in namespaces Cairn does not manage are not seen here and
 *    surface through Argo CD's sync message instead, see lib/argocd-diagnosis.ts).
 */

export type HostOwner = {
  host: string;
  source: 'cairn' | 'cluster';
  projectId?: string;
  projectName?: string;
  environmentId?: string;
  environmentName?: string;
  namespace?: string;
  ingress?: string;
};

export type EnvironmentRow = {
  id: string;
  name: string;
  domain: string | null;
  /** Custom domain of the environment (lib/environment-domain.ts); wins over `domain`. */
  customDomain?: string | null;
  namespace: string | null;
  projectId: string;
  projectName: string;
};

export type HostConflictDeps = {
  loadEnvironments: () => Promise<EnvironmentRow[]>;
  /** Ingresses of one namespace; may throw (RBAC, API down), which is treated as "not readable". */
  listIngresses: (namespace: string) => Promise<any[]>;
};

/** Lower-case host without scheme, port, path or trailing dot; null when it is not a host. */
export function normalizeHost(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let host = value.trim().toLowerCase();
  if (!host) return null;
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  host = host.split('/')[0].split('?')[0].split('#')[0];
  host = host.replace(/:\d+$/, '').replace(/\.$/, '');
  if (!host || !/^[a-z0-9*]([a-z0-9.*-]*[a-z0-9])?$/.test(host)) return null;
  return host;
}

/** Hosts in an Ingress's rules. */
export function ingressHosts(ingress: any): string[] {
  const rules: any[] = ingress?.spec?.rules || [];
  return rules.map((r) => normalizeHost(r?.host)).filter((h): h is string => !!h);
}

/** The host a deploy of `env` routes to (same rule as the deploy's Ingress step). */
export function environmentHost(env: Pick<Environment, 'domain' | 'namespace'> & { customDomain?: string | null }, project: Pick<Project, 'domain'> | null): string | null {
  return normalizeHost(env.customDomain) || normalizeHost(env.domain) || (env.namespace ? normalizeHost(`${env.namespace}.${project?.domain || process.env.DOMAIN || 'sslip.io'}`) : null);
}

/** Message naming who owns the host, written for the person deploying. */
export function hostConflictMessage(conflict: HostOwner, projectId?: string): string {
  let owner: string;
  if (conflict.environmentName && conflict.projectId && conflict.projectId === projectId) {
    owner = `the ${conflict.environmentName} environment of this project`;
  } else if (conflict.environmentName) {
    owner = `the ${conflict.environmentName} environment of project "${conflict.projectName || conflict.projectId}"`;
  } else {
    owner = `Ingress ${conflict.namespace}/${conflict.ingress}`;
  }
  const where = conflict.source === 'cluster' && conflict.ingress && conflict.environmentName
    ? ` (Ingress ${conflict.namespace}/${conflict.ingress})` : '';
  return `Host ${conflict.host} is already used by ${owner}${where}. Give this environment another domain, or remove the host from the other environment first.`;
}

function defaultDeps(): HostConflictDeps {
  return {
    async loadEnvironments() {
      const ds = await getDb();
      return ds.getRepository(Environment).createQueryBuilder('e')
        .innerJoin(Project, 'p', 'p.id = e.project_id')
        .select(['e.id AS id', 'e.name AS name', 'e.domain AS domain', 'e.custom_domain AS "customDomain"', 'e.namespace AS namespace', 'e.project_id AS "projectId"', 'p.name AS "projectName"'])
        .where('e.is_active = true')
        .andWhere('p.is_active = true')
        .andWhere('p.deleted_at IS NULL')
        .getRawMany();
    },
    async listIngresses(namespace: string) {
      const k8s = await import('@kubernetes/client-node');
      const kc = new k8s.KubeConfig();
      loadKubeConfig(kc);
      const res: any = await kc.makeApiClient(k8s.NetworkingV1Api).listNamespacedIngress({ namespace });
      return (res?.body || res)?.items || [];
    },
  };
}

const CLUSTER_READ_MS = 5000;
const CLUSTER_CONCURRENCY = 8;

/**
 * Owners of `hosts` other than the environment itself. An empty list means no clash was found
 * (cluster reads that fail are skipped: the check never blocks a deploy by itself).
 */
export async function findHostConflicts(
  opts: { projectId: string; environmentId: string; hosts: (string | null | undefined)[]; cluster?: boolean },
  deps: HostConflictDeps = defaultDeps(),
): Promise<HostOwner[]> {
  const hosts = [...new Set(opts.hosts.map(normalizeHost).filter((h): h is string => !!h))];
  if (!hosts.length) return [];
  let rows: EnvironmentRow[];
  try {
    rows = (await deps.loadEnvironments()) || [];
  } catch (err: any) {
    console.warn(`[host-conflicts] environments could not be read, host check skipped: ${err?.message || err}`);
    return [];
  }
  const self = rows.find((r) => r.id === opts.environmentId);
  const selfNamespace = self?.namespace || null;
  const isSelf = (row: EnvironmentRow) =>
    row.id === opts.environmentId
    || (!!selfNamespace && row.namespace === selfNamespace)
    // Preview rows of one project share a namespace and are re-created per branch deploy.
    || (row.projectId === opts.projectId && row.name === 'preview' && self?.name === 'preview');

  const conflicts: HostOwner[] = [];
  for (const row of rows) {
    if (isSelf(row)) continue;
    // The host the environment routes: its custom domain when set, else its assigned host.
    const host = normalizeHost(row.customDomain) || normalizeHost(row.domain);
    if (host && hosts.includes(host)) {
      conflicts.push({ host, source: 'cairn', projectId: row.projectId, projectName: row.projectName,
        environmentId: row.id, environmentName: row.name, namespace: row.namespace || undefined });
    }
  }

  if (opts.cluster !== false) {
    const byNamespace: Record<string, EnvironmentRow> = {};
    for (const row of rows) if (row.namespace && !isSelf(row) && !byNamespace[row.namespace]) byNamespace[row.namespace] = row;
    const namespaces = Object.keys(byNamespace);
    for (let i = 0; i < namespaces.length; i += CLUSTER_CONCURRENCY) {
      const batch = namespaces.slice(i, i + CLUSTER_CONCURRENCY);
      const lists = await Promise.all(batch.map((ns) => withTimeout(deps.listIngresses(ns), CLUSTER_READ_MS, [] as any[])));
      batch.forEach((namespace, idx) => {
        const row = byNamespace[namespace];
        for (const ingress of lists[idx] || []) {
          for (const host of ingressHosts(ingress)) {
            if (!hosts.includes(host)) continue;
            if (conflicts.some((c) => c.host === host && c.namespace === namespace)) continue;
            conflicts.push({ host, source: 'cluster', projectId: row.projectId, projectName: row.projectName,
              environmentId: row.id, environmentName: row.name, namespace, ingress: ingress?.metadata?.name });
          }
        }
      });
    }
  }
  return conflicts;
}

/** Thrown by deploys whose host belongs to another environment (HTTP 409). */
export class HostConflictError extends Error {
  readonly statusCode = 409;
  readonly code = 'host_conflict';
  constructor(readonly conflicts: HostOwner[], projectId?: string) {
    super(conflicts.map((c) => hostConflictMessage(c, projectId)).join(' '));
  }
}

/** Throws HostConflictError when another environment owns one of `hosts`. */
export async function assertHostsFree(
  opts: { projectId: string; environmentId: string; hosts: (string | null | undefined)[]; cluster?: boolean },
  deps?: HostConflictDeps,
): Promise<void> {
  const conflicts = await findHostConflicts(opts, deps);
  if (conflicts.length) throw new HostConflictError(conflicts, opts.projectId);
}

/**
 * An ingress-nginx admission refusal in a sync message:
 *   host "app.example.com" and path "/" is already defined in ingress shop-prod/web
 */
export function parseIngressHostClash(message: string): { host: string; namespace: string; ingress: string } | null {
  const m = /host "([^"]+)" and path "[^"]*" is already defined in ingress ([a-z0-9-]+)\/([a-z0-9.-]+)/i.exec(message || '');
  return m ? { host: m[1].toLowerCase(), namespace: m[2], ingress: m[3] } : null;
}
