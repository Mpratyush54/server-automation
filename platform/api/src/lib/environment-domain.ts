import { normalizeHost } from './host-conflicts';
import { loadKubeConfig } from './kube-config';

/**
 * Environment hosts and custom domains.
 *
 * Every environment is served at one host. Precedence, highest first:
 *  1. the environment's custom domain (environments.custom_domain, e.g. app.example.com);
 *  2. <namespace>.<project domain>;
 *  3. <namespace>.<DOMAIN of the install> (or sslip.io when none is set).
 * environments.domain always holds the resulting host, so every reader (deploys, Ingress, TLS,
 * host-conflict checks, status pages, telemetry origins) follows the custom domain without
 * knowing about it. A project domain change only moves environments without a custom domain.
 *
 * Argo CD-managed apps: the user's manifests are not edited. Cairn already creates the
 * environment's Ingress itself on every deploy (lib/deploy-op.ts, sdk register), pointing at the
 * Service the manifests define, with the cert-manager annotation. That Ingress carries the
 * environment host, so a custom domain needs no file in the repository. Saving a domain also
 * moves the Ingresses Cairn manages in the namespace to the new host right away.
 */

export class CustomDomainError extends Error {
  readonly statusCode = 400;
  readonly code = 'invalid_custom_domain';
}

/** A custom domain as stored: lower-case host, or null to clear it. Throws CustomDomainError. */
export function normalizeCustomDomain(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new CustomDomainError('The domain must be text, for example app.example.com.');
  if (!value.trim()) return null;
  const host = normalizeHost(value);
  if (!host || host.length > 200) throw new CustomDomainError('Enter a host name such as app.example.com.');
  if (host.includes('*')) throw new CustomDomainError('Wildcard domains are not supported here. Enter one host, such as app.example.com.');
  if (!host.includes('.')) throw new CustomDomainError('Enter a full host name with a dot, such as app.example.com.');
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(host)) throw new CustomDomainError('Enter a host name, not an IP address. For an IP, use <ip>.sslip.io.');
  if (host === 'example.com' || host.endsWith('.example.com') || host.endsWith('.example.org')) {
    throw new CustomDomainError('example.com is a placeholder. Enter a domain you own.');
  }
  return host;
}

type EnvLike = { name?: string | null; namespace?: string | null; customDomain?: string | null; domain?: string | null };
type ProjectLike = { domain?: string | null } | null | undefined;

/** The base domain environments live under: the project's, else the install's. */
export function baseDomain(project: ProjectLike, env: NodeJS.ProcessEnv = process.env): string {
  return normalizeHost(project?.domain) || normalizeHost(env.DOMAIN) || 'sslip.io';
}

/** <namespace>.<base domain>: the host without a custom domain. */
export function defaultEnvironmentHost(env: EnvLike, project: ProjectLike, base?: string): string | null {
  if (!env.namespace) return null;
  return normalizeHost(`${env.namespace}.${base ? normalizeHost(base) || base : baseDomain(project)}`);
}

/** The host the environment is served at (custom domain first). */
export function resolveEnvironmentHost(env: EnvLike, project: ProjectLike): string | null {
  return normalizeHost(env.customDomain) || defaultEnvironmentHost(env, project);
}

export type PlannedHost = { environmentId: string; environmentName: string; host: string };

/**
 * Hosts a project domain change would give its environments. Environments with a custom domain
 * keep it and are left out; preview environments get per-branch hosts and are left out too.
 */
export function hostsForProjectDomain(envs: (EnvLike & { id: string; isActive?: boolean })[], newDomain: string): PlannedHost[] {
  const out: PlannedHost[] = [];
  for (const env of envs) {
    if (env.isActive === false || env.name === 'preview' || normalizeHost(env.customDomain)) continue;
    const host = defaultEnvironmentHost(env, null, newDomain);
    if (host) out.push({ environmentId: env.id, environmentName: String(env.name), host });
  }
  return out;
}

export type IngressApi = {
  list: (namespace: string) => Promise<any[]>;
  replace: (namespace: string, name: string, body: any) => Promise<void>;
};

async function defaultIngressApi(): Promise<IngressApi> {
  const k8s = await import('@kubernetes/client-node');
  const kc = new k8s.KubeConfig();
  loadKubeConfig(kc);
  const api = kc.makeApiClient(k8s.NetworkingV1Api);
  return {
    async list(namespace) {
      const res: any = await api.listNamespacedIngress({ namespace, labelSelector: 'app.kubernetes.io/managed-by=platform' });
      return (res?.body || res)?.items || [];
    },
    async replace(namespace, name, body) {
      await api.replaceNamespacedIngress({ namespace, name, body });
    },
  };
}

/**
 * Point the Ingresses Cairn manages in `namespace` from `fromHost` to `toHost` (rule host and TLS
 * host; cert-manager then issues a certificate for the new host). Ingresses from the user's own
 * manifests are not touched. Returns how many were moved.
 */
export async function retargetManagedIngresses(namespace: string, fromHost: string | null, toHost: string, api?: IngressApi): Promise<number> {
  const from = normalizeHost(fromHost);
  const to = normalizeHost(toHost);
  if (!namespace || !from || !to || from === to) return 0;
  const client = api || await defaultIngressApi();
  let moved = 0;
  for (const ingress of await client.list(namespace)) {
    if (ingress?.metadata?.labels?.['app.kubernetes.io/managed-by'] !== 'platform') continue;
    const rules: any[] = ingress?.spec?.rules || [];
    if (!rules.some((r) => normalizeHost(r?.host) === from)) continue;
    for (const r of rules) if (normalizeHost(r?.host) === from) r.host = to;
    for (const t of ingress?.spec?.tls || []) {
      if (Array.isArray(t?.hosts)) t.hosts = t.hosts.map((h: string) => (normalizeHost(h) === from ? to : h));
    }
    await client.replace(namespace, ingress.metadata.name, ingress);
    moved++;
  }
  return moved;
}
