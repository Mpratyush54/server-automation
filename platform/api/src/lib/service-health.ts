/**
 * Built-in service health for the status page (GET /bootstrap/status). Each service is found
 * by the labels its chart sets (platformctl/internal/components), not by "any pod in the
 * namespace": Grafana, Prometheus and Loki share `monitoring`, and Redis shares `databases`
 * with Postgres and MongoDB. Optional services that are absent report `not_installed`.
 */

export type ServiceStatus = 'running' | 'degraded' | 'offline' | 'not_installed' | 'unknown';

export interface PodLike {
  status?: string;
  ready?: boolean;
  labels?: Record<string, string>;
}

export interface ServiceSpec {
  key: string;
  namespace: string;
  /** Any of these label sets matches (equality on every key). `{}` = every pod in the namespace. */
  selectors: Record<string, string>[];
  /** Installed only when enabled (Portainer, monitoring, Loki, Argo CD, cert-manager). */
  optional: boolean;
}

export const SERVICE_SPECS: ServiceSpec[] = [
  // Bitnami redis chart (standalone or replication + sentinel).
  { key: 'redis', namespace: 'databases', selectors: [{ 'app.kubernetes.io/name': 'redis' }], optional: false },
  // Bitnami minio chart (bundled object storage only).
  { key: 'minio', namespace: 'storage', selectors: [{ 'app.kubernetes.io/name': 'minio' }], optional: false },
  { key: 'argocd', namespace: 'argocd', selectors: [{ 'app.kubernetes.io/part-of': 'argocd' }], optional: true },
  // kube-prometheus-stack: the grafana subchart, and the operator's Prometheus pods.
  { key: 'grafana', namespace: 'monitoring', selectors: [{ 'app.kubernetes.io/name': 'grafana' }], optional: true },
  { key: 'prometheus', namespace: 'monitoring', selectors: [{ 'app.kubernetes.io/name': 'prometheus' }], optional: true },
  // grafana/loki (full profile) labels app.kubernetes.io/name; loki-stack (standard) labels app=loki.
  { key: 'loki', namespace: 'monitoring', selectors: [{ 'app.kubernetes.io/name': 'loki' }, { app: 'loki' }], optional: true },
  { key: 'portainer', namespace: 'portainer', selectors: [{}], optional: true },
  { key: 'cert-manager', namespace: 'cert-manager', selectors: [{}], optional: true },
  { key: 'ingress-nginx', namespace: 'ingress-nginx', selectors: [{}], optional: false },
];

function matches(pod: PodLike, selectors: Record<string, string>[]): boolean {
  const labels = pod.labels || {};
  return selectors.some((sel) => Object.entries(sel).every(([k, v]) => labels[k] === v));
}

export interface ServiceHealth { status: ServiceStatus; ready: number; total: number }

/**
 * Health of one service from its namespace's pods (`null` = the namespace could not be read).
 * Finished Job pods (Succeeded) and evicted pods (Failed) are left out: their owners replace them.
 */
export function serviceHealth(spec: ServiceSpec, pods: PodLike[] | null): ServiceHealth {
  if (pods === null) return { status: 'unknown', ready: 0, total: 0 };
  const mine = pods.filter((p) => matches(p, spec.selectors));
  const live = mine.filter((p) => p.status !== 'Succeeded' && p.status !== 'Failed');
  const ready = live.filter((p) => p.status === 'Running' && p.ready !== false).length;
  if (live.length === 0) {
    return { status: mine.length === 0 && spec.optional ? 'not_installed' : 'offline', ready: 0, total: 0 };
  }
  const status: ServiceStatus = ready === live.length ? 'running' : ready > 0 ? 'degraded' : 'offline';
  return { status, ready, total: live.length };
}

/** Health of every service in `specs`, from pods listed per namespace. */
export function servicesHealth(podsByNamespace: Record<string, PodLike[] | null>, specs: ServiceSpec[] = SERVICE_SPECS): Record<string, ServiceHealth> {
  const out: Record<string, ServiceHealth> = {};
  for (const spec of specs) {
    out[spec.key] = serviceHealth(spec, spec.namespace in podsByNamespace ? podsByNamespace[spec.namespace] : null);
  }
  return out;
}
