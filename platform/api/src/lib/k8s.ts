import { releaseEnv } from './release-version';
import { createHash } from 'crypto';
import { assignedNamespace } from './project-namespace';
import * as k8s from '@kubernetes/client-node';
import { PassThrough } from 'stream';
import { deploymentRestartAnnotationsPatch, deploymentRestartJsonPatch } from './deployment-restart-patch';
import { loadKubeConfig } from './kube-config';
import { triggerArgoSync } from './argocd';
import { argoSourcePath, DEFAULT_DEPLOY_FOLDER } from './deploy-folder';
import { buildNodeResourceMetrics, type NodeResourceMetrics } from './node-metrics';
import { ContainerResources, PREVIEW_DEFAULT_RESOURCES, containerResourcesBlock } from './app-resources';
import { storedEnvironmentResources } from './app-resources-store';

/**
 * The namespace baseline with the project's ResourceQuota overrides (lib/environment-baselines.ts),
 * so previews, Ingress writes and Argo CD syncs do not reset the quota set under Usage. Loaded lazily:
 * environment-baselines pulls in the database layer.
 */
async function ensureProjectNamespace(projectId: string, env: { name: string; namespace: string }): Promise<unknown> {
  return (await import('./environment-baselines')).ensureNamespaceWithProjectSettings(projectId, env);
}

export type { NodeResourceMetrics } from './node-metrics';
export { parseResourceQuantity, buildNodeResourceMetrics } from './node-metrics';

// ── Kubernetes client (in-cluster when running in a pod, local kubeconfig otherwise) ──
function makeKubeConfig(): k8s.KubeConfig {
  const kc = new k8s.KubeConfig();
  loadKubeConfig(kc); // in-cluster ServiceAccount, else KUBECONFIG / ~/.kube/config
  return kc;
}

const kc = makeKubeConfig();
const coreApi  = kc.makeApiClient(k8s.CoreV1Api);
const appsApi  = kc.makeApiClient(k8s.AppsV1Api);

// ──────────────────────────────────────────────────────────────────────────────
// Connection check
// ──────────────────────────────────────────────────────────────────────────────
const CLUSTER_READ_TIMEOUT_MS = Number(process.env.K8S_READ_TIMEOUT_MS) || 4000;

/**
 * A bounded, retried cluster read for status pages. On an HA cluster the in-cluster Service
 * (kubernetes.default) still lists a server that just died until its endpoint expires, so one
 * request can fail or hang on that server while the others answer. A second attempt opens a
 * new connection, which kube-proxy normally sends to a healthy server. Client errors (4xx,
 * e.g. RBAC) are not retried.
 */
export async function clusterRead<T>(fn: () => Promise<T>, attempts = 2, timeoutMs = CLUSTER_READ_TIMEOUT_MS): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Kubernetes API request timed out')), timeoutMs);
        timer.unref?.();
      });
      return await Promise.race([fn(), timeout]);
    } catch (err: any) {
      last = err;
      const code = Number(err?.code ?? err?.statusCode);
      if (code >= 400 && code < 500) break;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  throw last;
}

export async function checkK8sConnection(): Promise<boolean> {
  try {
    await clusterRead(() => coreApi.listNamespace({ limit: 1 }));
    return true;
  } catch {
    return false;
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Nodes
// ──────────────────────────────────────────────────────────────────────────────
export async function getK8sNodes(): Promise<any[]> {
  try {
    const res = await clusterRead(() => coreApi.listNode());
    return (res.items || []).map((node: any) => {
      const addresses = node.status?.addresses || [];
      const internalIp = addresses.find((a: any) => a.type === 'InternalIP')?.address || '—';
      const isControlPlane = Object.keys(node.metadata?.labels || {}).some(
        (l) => l.includes('control-plane') || l.includes('master')
      );
      const readyCond = node.status?.conditions?.find((c: any) => c.type === 'Ready');
      return {
        name: node.metadata?.name,
        ip: internalIp,
        role: isControlPlane ? 'master' : 'worker',
        status: readyCond?.status === 'True' ? 'Ready' : 'NotReady',
        cpu: `${node.status?.allocatable?.cpu || '?'} Core`,
        memory: node.status?.allocatable?.memory || '?',
      };
    });
  } catch (err: any) {
    console.warn(`[k8s] getK8sNodes failed: ${err.message}`);
    return [];
  }
}

/**
 * Live node CPU/memory from metrics.k8s.io (metrics-server) plus allocatable capacity.
 * Returns metricsAvailable=false and an empty list when the metrics API is missing — never invents data.
 */
export async function getK8sNodeMetrics(
  deps?: {
    listNodes?: () => Promise<{ items?: any[] }>;
    getNodeMetrics?: () => Promise<{ items?: any[] }>;
  },
): Promise<{ metricsAvailable: boolean; nodes: NodeResourceMetrics[] }> {
  try {
    const listNodes = deps?.listNodes ?? (() => coreApi.listNode());
    const getNodeMetrics = deps?.getNodeMetrics ?? (() => new k8s.Metrics(kc).getNodeMetrics());
    const [nodeRes, metricsRes] = await Promise.all([listNodes(), getNodeMetrics()]);
    return {
      metricsAvailable: true,
      nodes: buildNodeResourceMetrics(nodeRes.items || [], metricsRes.items || []),
    };
  } catch (err: any) {
    console.warn(`[k8s] getK8sNodeMetrics failed: ${err.message}`);
    return { metricsAvailable: false, nodes: [] };
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Namespaces
// ──────────────────────────────────────────────────────────────────────────────
export async function getK8sNamespaces(): Promise<any[]> {
  try {
    const res = await clusterRead(() => coreApi.listNamespace());
    return (res.items || []).map((ns: any) => {
      const created = new Date(ns.metadata?.creationTimestamp);
      const ageDays = Math.floor((Date.now() - created.getTime()) / 86_400_000);
      return {
        name: ns.metadata?.name,
        status: ns.status?.phase || 'Active',
        age: `${ageDays}d`,
      };
    });
  } catch (err: any) {
    console.warn(`[k8s] getK8sNamespaces failed: ${err.message}`);
    return [];
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Pods
// ──────────────────────────────────────────────────────────────────────────────
export async function getK8sPods(namespace?: string): Promise<any[]> {
  try {
    const res = await clusterRead(() => namespace
      ? coreApi.listNamespacedPod({ namespace })
      : coreApi.listPodForAllNamespaces());

    return (res.items || []).map((pod: any) => {
      const containerStatuses = pod.status?.containerStatuses || [];
      const restarts = containerStatuses.reduce(
        (acc: number, c: any) => acc + (c.restartCount || 0),
        0
      );
      const created = new Date(pod.metadata?.creationTimestamp);
      const diffMs = Date.now() - created.getTime();
      const h = Math.floor(diffMs / 3_600_000);
      const m = Math.floor((diffMs % 3_600_000) / 60_000);
      return {
        name: pod.metadata?.name,
        namespace: pod.metadata?.namespace,
        status: pod.status?.phase,
        restarts,
        age: h > 0 ? `${h}h ${m}m` : `${m}m`,
        node: pod.spec?.nodeName || '—',
        // Every container ready (service health on the status page).
        ready: containerStatuses.length > 0 && containerStatuses.every((c: any) => c.ready === true),
        labels: pod.metadata?.labels || {},
      };
    });
  } catch (err: any) {
    console.warn(`[k8s] getK8sPods failed: ${err.message}`);
    throw err;
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Pod logs
// ──────────────────────────────────────────────────────────────────────────────
export async function getPodLogs(namespace: string, podName: string): Promise<string> {
  try {
    const res = await coreApi.readNamespacedPodLog({
      name: podName,
      namespace,
      tailLines: 100,
    });
    return res;
  } catch (err: any) {
    console.warn(`[k8s] getPodLogs failed for ${podName}: ${err.message}`);
    return `Failed to fetch logs: ${err.message}`;
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Delete pod
// ──────────────────────────────────────────────────────────────────────────────
export async function deletePod(namespace: string, podName: string): Promise<boolean> {
  try {
    await coreApi.deleteNamespacedPod({ name: podName, namespace });
    return true;
  } catch (err: any) {
    console.warn(`[k8s] deletePod failed: ${err.message}`);
    throw err;
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Preview deployments (branch preview environments)
// ──────────────────────────────────────────────────────────────────────────────
/** Port preview containers listen on (PORT env), matching source workloads. */
export const PREVIEW_CONTAINER_PORT = 8080;

export async function deployK8sPreview(
  projectName: string,
  branch: string,
  imageTag: string,
  projectId: string,
  release: string = imageTag,
  options: { pullSecret?: boolean; resources?: ContainerResources | null } = {},
): Promise<boolean> {
  const sanitized = branch
    .replace(/^(feature|fix|chore)\//i, '')
    .replace(/[^a-zA-Z0-9-]/g, '-')
    .toLowerCase()
    .replace(/--+/g, '-')
    .replace(/^-|-$/g, '');

  if (!projectId) throw new Error('Immutable project ID is required for preview creation');
  const deploymentName = previewResourceName(projectId, branch);
  const projectSlug = projectName.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/--+/g, '-').replace(/^-|-$/g, '');
  const baseDomain = process.env.DOMAIN || 'sslip.io';
  const domain = `${deploymentName}.preview.${baseDomain}`;
  // Allow full image refs (nginx:alpine, ghcr.io/org/app:tag); otherwise GitLab registry convention.
  const image =
    imageTag.includes('/') || imageTag.includes(':')
      ? imageTag
      : `registry.gitlab.com/platform/${projectName}:${imageTag}`;

  try {
    const namespace = previewNamespace(projectId);
    await ensureProjectNamespace(projectId, { name: 'preview', namespace });
    // Images from the build registry need the project's pull-only credential, as source workloads do.
    if (options.pullSecret) await (await import('./source-deploy')).applySourcePullSecret(namespace, projectId);
    // Configuration > Environments > preview > Container resources, else the built-in values.
    const resources = options.resources === undefined ? await storedEnvironmentResources(projectId, 'preview') : options.resources;
    const sourceDeploy = await import('./source-deploy');
    const envState = await (await import('./env-secrets')).readEnvSecretState(namespace, coreApi as any);

    // Create/patch Deployment
    const deployment: k8s.V1Deployment = {
      metadata: { name: deploymentName, namespace, labels: { app: deploymentName, branch: sanitized.slice(0, 63), project: projectSlug.slice(0, 63), 'platform-project-id': projectId } },
      spec: {
        replicas: 1,
        selector: { matchLabels: { app: deploymentName } },
        template: {
          // cairn-env checksum: a variable change rolls the preview (lib/env-secrets.ts).
          metadata: { labels: { app: deploymentName }, annotations: sourceDeploy.generatedTemplateAnnotations(envState.checksum) },
          spec: {
            automountServiceAccountToken: false,
            ...(options.pullSecret ? { imagePullSecrets: [{ name: 'source-registry' }] } : {}),
            securityContext: { runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } },
            containers: [{
              name: 'web',
              image,
              // Same contract as source workloads: the app listens on $PORT (8080). A non-root
              // container without capabilities cannot bind port 80.
              // cairn-env and cairn-sdk are written by the deploy (lib/env-secrets.ts). No
              // imagePullSecrets here: the default ServiceAccount carries cairn-registry when stored.
              envFrom: sourceDeploy.generatedEnvFrom(),
              env: [{ name: 'PORT', value: String(PREVIEW_CONTAINER_PORT) }, ...releaseEnv(release)],
              resources: containerResourcesBlock(resources || PREVIEW_DEFAULT_RESOURCES),
              readinessProbe: { tcpSocket: { port: PREVIEW_CONTAINER_PORT }, periodSeconds: 2, failureThreshold: 30 },
              securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } },
              ports: [{ containerPort: PREVIEW_CONTAINER_PORT }],
            }],
          },
        },
      },
    };

    try {
      await appsApi.createNamespacedDeployment({ namespace, body: deployment });
    } catch {
      await appsApi.replaceNamespacedDeployment({ name: deploymentName, namespace, body: deployment });
    }

    // Create/patch Service
    const svc: k8s.V1Service = {
      metadata: { name: deploymentName, namespace, labels: { 'platform-project-id': projectId } },
      spec: {
        selector: { app: deploymentName },
        ports: [{ port: 80, targetPort: PREVIEW_CONTAINER_PORT as any }],
      },
    };
    try {
      await coreApi.createNamespacedService({ namespace, body: svc });
    } catch {
      // Already exists: replace selector/ports (a preview created before the port change still
      // targets port 80). A Service replace needs the current resourceVersion and clusterIP.
      try {
        const current: any = await coreApi.readNamespacedService({ name: deploymentName, namespace });
        const existing = current.body || current;
        await coreApi.replaceNamespacedService({ name: deploymentName, namespace, body: {
          ...svc,
          metadata: { ...svc.metadata, resourceVersion: existing.metadata?.resourceVersion },
          spec: { ...svc.spec, clusterIP: existing.spec?.clusterIP, clusterIPs: existing.spec?.clusterIPs },
        } });
      } catch (e: any) {
        console.warn(`[k8s] preview service: ${e.message}`);
      }
    }

    // Ingress so the preview URL is reachable
    const networkApi = kc.makeApiClient(k8s.NetworkingV1Api);
    const ingress: k8s.V1Ingress = {
      metadata: {
        name: deploymentName,
        namespace,
        labels: { 'platform-project-id': projectId },
        annotations: {
          'kubernetes.io/ingress.class': 'nginx',
          'cert-manager.io/cluster-issuer': 'letsencrypt-prod',
        },
      },
      spec: {
        ingressClassName: 'nginx',
        tls: [{ hosts: [domain], secretName: `${deploymentName}-tls` }],
        rules: [{
          host: domain,
          http: {
            paths: [{
              path: '/',
              pathType: 'Prefix',
              backend: { service: { name: deploymentName, port: { number: 80 } } },
            }],
          },
        }],
      },
    };
    try {
      await networkApi.createNamespacedIngress({ namespace, body: ingress });
    } catch {
      try {
        await networkApi.replaceNamespacedIngress({ name: deploymentName, namespace, body: ingress });
      } catch (e: any) {
        console.warn(`[k8s] preview ingress: ${e.message}`);
      }
    }

    console.log(`[k8s] Preview deployed: ${deploymentName} → https://${domain} (image=${image})`);
    return true;
  } catch (err: any) {
    console.warn(`[k8s] deployK8sPreview failed: ${err.message}`);
    return false;
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Terminate preview
// ──────────────────────────────────────────────────────────────────────────────
/**
 * Previews run in the project's own preview namespace (previewNamespace); earlier releases used
 * the shared `preview` namespace. Without a recorded namespace both are checked, the project's
 * first: callers used to look only in `preview`, so closing a pull request never found (and
 * never removed) a preview deployed by this release.
 */
export async function terminateK8sPreview(branch: string, projectId?: string, storedName?: string, namespace?: string): Promise<boolean> {
  if (!projectId || !storedName) throw new Error('Recorded project preview identity required; legacy previews need administrator migration');
  const deploymentName = storedName;
  const ignoreMissing = (err: any) => { if (err.code !== 404 && err.statusCode !== 404) throw err; };
  const own = previewNamespace(projectId);
  const candidates = namespace ? [namespace] : [own, 'preview'];
  const networkApi = kc.makeApiClient(k8s.NetworkingV1Api);
  try {
    for (const ns of candidates) {
      let response: any;
      try { response = await appsApi.readNamespacedDeployment({ name: deploymentName, namespace: ns }); }
      catch (err: any) {
        ignoreMissing(err);
        // Already gone (preview decay, manual cleanup). In the project's own namespace the
        // Service and Ingress left behind are removed too; the shared namespace is not touched.
        if (ns === own) {
          await coreApi.deleteNamespacedService({ name: deploymentName, namespace: ns }).catch(ignoreMissing);
          await networkApi.deleteNamespacedIngress({ name: deploymentName, namespace: ns }).catch(ignoreMissing);
        }
        continue;
      }
      const deployment = response.body || response;
      if (deployment.metadata?.labels?.['platform-project-id'] !== projectId) throw new Error('Preview ownership could not be verified');
      await appsApi.deleteNamespacedDeployment({ name: deploymentName, namespace: ns }).catch(ignoreMissing);
      await coreApi.deleteNamespacedService({ name: deploymentName, namespace: ns }).catch(ignoreMissing);
      await networkApi.deleteNamespacedIngress({ name: deploymentName, namespace: ns }).catch(ignoreMissing);
      return true;
    }
    // Nothing left to remove: closing the pull request must not fail and be redelivered.
    return true;
  } catch (err: any) {
    console.warn(`[k8s] terminateK8sPreview failed: ${err.message}`);
    return false;
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// ArgoCD Application create / update / sync (Git pull path)
// ──────────────────────────────────────────────────────────────────────────────

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/--+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
}

export function argoAppName(projectName: string, envName: string, projectId?: string): string {
  if (projectId) return assignedNamespace(projectName, envName, projectId);
  return `${slugify(projectName)}-${slugify(envName)}`.slice(0, 63);
}

/**
 * Ensure an Ingress exists for a project service host with Let's Encrypt TLS
 * (including *.sslip.io — HTTP-01 works for individual FQDNs).
 */
export async function ensureProjectIngress(opts: {
  projectId: string;
  environmentName: string;
  name: string;
  namespace: string;
  host: string;
  serviceName: string;
  servicePort?: number;
}): Promise<{ ok: boolean; host: string; error?: string }> {
  const { name, namespace, host, serviceName, servicePort = 80 } = opts;
  if (!host || host.includes('example.com')) {
    return { ok: false, host, error: 'No real host configured — set project domain first' };
  }

  const secretName = `${slugify(name)}-tls`.slice(0, 63);
  const ingressName = slugify(name).slice(0, 63);
  const networkApi = kc.makeApiClient(k8s.NetworkingV1Api);

  await ensureProjectNamespace(opts.projectId, { name: opts.environmentName, namespace });

  const ingress: k8s.V1Ingress = {
    metadata: {
      name: ingressName,
      namespace,
      annotations: {
        'kubernetes.io/ingress.class': 'nginx',
        'cert-manager.io/cluster-issuer': 'letsencrypt-prod',
        'nginx.ingress.kubernetes.io/ssl-redirect': 'true',
      },
      labels: {
        'app.kubernetes.io/managed-by': 'platform',
      },
    },
    spec: {
      ingressClassName: 'nginx',
      tls: [{ hosts: [host], secretName }],
      rules: [{
        host,
        http: {
          paths: [{
            path: '/',
            pathType: 'Prefix',
            backend: { service: { name: serviceName, port: { number: servicePort } } },
          }],
        },
      }],
    },
  };

  try {
    try {
      await networkApi.createNamespacedIngress({ namespace, body: ingress });
    } catch {
      try {
        const existing: any = await networkApi.readNamespacedIngress({
          name: ingressName,
          namespace,
        });
        const body = existing.body || existing;
        ingress.metadata!.resourceVersion = body.metadata?.resourceVersion;
        await networkApi.replaceNamespacedIngress({
          name: ingressName,
          namespace,
          body: ingress,
        });
      } catch (replaceErr: any) {
        console.warn(`[k8s] ingress replace failed for ${host}:`, replaceErr.message);
        throw replaceErr;
      }
    }
    console.log(`[k8s] Ingress ready: https://${host} → ${namespace}/${serviceName}`);
    return { ok: true, host };
  } catch (err: any) {
    console.error(`[k8s] ensureProjectIngress failed for ${host}:`, err.message);
    return { ok: false, host, error: err.message };
  }
}

export async function ensureAndSyncArgoApp(opts: {
  projectId?: string;
  environmentName?: string;
  appName: string;
  repoURL: string;
  path?: string;
  targetRevision: string;
  namespace: string;
  imageTag?: string;
  /** Path used for a new Application when `path` is not given (an existing one keeps its path). */
  defaultPath?: string;
}): Promise<{ ok: boolean; error?: string; path?: string }> {
  const {
    appName,
    repoURL,
    targetRevision,
    namespace,
    imageTag,
  } = opts;

  if (!repoURL) {
    return { ok: false, error: 'Project has no repositoryUrl — set a GitHub/GitLab URL to pull & deploy' };
  }

  try {
    if (opts.projectId) await ensureProjectNamespace(opts.projectId, { name: opts.environmentName || 'development', namespace });
    else {
      const ns = await coreApi.readNamespace({ name: namespace });
      const id = ns.metadata?.labels?.['platform.io/project'];
      if (!id) throw new Error('Project namespace baseline required before syncing');
      await ensureProjectNamespace(id, { name: ns.metadata!.labels!['platform.io/env'], namespace });
    }
    const customApi = kc.makeApiClient(k8s.CustomObjectsApi);
    let app: any = null;

    try {
      const existing: any = await customApi.getNamespacedCustomObject({
        group: 'argoproj.io',
        version: 'v1alpha1',
        namespace: 'argocd',
        plural: 'applications',
        name: appName,
      });
      app = existing.body || existing;
    } catch {
      app = null;
    }

    // Never reset the deploy folder: without an explicit path the Application keeps its own.
    const path = argoSourcePath(opts.path || null, app?.spec?.source?.path, opts.defaultPath || DEFAULT_DEPLOY_FOLDER);

    const application = {
      apiVersion: 'argoproj.io/v1alpha1',
      kind: 'Application',
      metadata: {
        name: appName,
        namespace: 'argocd',
        labels: {
          'app.kubernetes.io/managed-by': 'platform',
        },
        ...(app?.metadata?.resourceVersion
          ? { resourceVersion: app.metadata.resourceVersion }
          : {}),
      },
      spec: {
        project: 'default',
        source: {
          repoURL,
          targetRevision: targetRevision || 'HEAD',
          path,
          ...(imageTag && app?.spec?.source?.helm
            ? {
                helm: {
                  ...(app.spec.source.helm || {}),
                  parameters: [
                    ...((app.spec.source.helm?.parameters || []).filter(
                      (p: any) => p.name !== 'image.tag'
                    )),
                    { name: 'image.tag', value: imageTag },
                  ],
                },
              }
            : {}),
        },
        destination: {
          server: 'https://kubernetes.default.svc',
          namespace,
        },
        ignoreDifferences: [
          ...(app?.spec?.ignoreDifferences || []).filter((r: any) => !r.jqPathExpressions?.some((v: string) => v.includes('PLATFORM_RELEASE'))),
          ...['Deployment', 'StatefulSet'].map(kind => ({ group: 'apps', kind,
            jqPathExpressions: ['.spec.template.spec | (.containers[], .initContainers[]?) | .env[]? | select(.name == "PLATFORM_RELEASE" or .name == "OTEL_SERVICE_VERSION" or .name == "OTEL_RESOURCE_ATTRIBUTES")'],
          })),
        ],
        syncPolicy: {
          automated: { prune: true, selfHeal: true },
          syncOptions: ['RespectIgnoreDifferences=true'],
        },
      },
    };

    if (app) {
      await customApi.replaceNamespacedCustomObject({
        group: 'argoproj.io',
        version: 'v1alpha1',
        namespace: 'argocd',
        plural: 'applications',
        name: appName,
        body: application as any,
      });
    } else {
      await customApi.createNamespacedCustomObject({
        group: 'argoproj.io',
        version: 'v1alpha1',
        namespace: 'argocd',
        plural: 'applications',
        body: application as any,
      });
    }

    // Trigger an explicit sync (merge-patch content type; see triggerArgoSync)
    try {
      await triggerArgoSync(customApi, appName, targetRevision || 'HEAD');
    } catch (syncErr: any) {
      console.warn(`[argo] sync trigger warning for ${appName}:`, syncErr.message);
    }

    return { ok: true, path };
  } catch (err: any) {
    console.error(`[argo] ensureAndSyncArgoApp failed for ${appName}:`, err.message);
    return { ok: false, error: err.message };
  }
}

/** @deprecated prefer ensureAndSyncArgoApp — kept for callers that only bump image.tag */
export async function updateArgoCDApp(appName: string, imageTag: string): Promise<boolean> {
  try {
    const customApi = kc.makeApiClient(k8s.CustomObjectsApi);
    const appResponse: any = await customApi.getNamespacedCustomObject({
      group: 'argoproj.io',
      version: 'v1alpha1',
      namespace: 'argocd',
      plural: 'applications',
      name: appName,
    });
    const app = appResponse.body || appResponse;
    const repoURL = app?.spec?.source?.repoURL;
    const path = app?.spec?.source?.path || DEFAULT_DEPLOY_FOLDER;
    const revision = app?.spec?.source?.targetRevision || 'HEAD';
    const namespace = app?.spec?.destination?.namespace || 'default';
    if (!repoURL) return false;
    const result = await ensureAndSyncArgoApp({
      appName,
      repoURL,
      path,
      targetRevision: revision,
      namespace,
      imageTag,
    });
    return result.ok;
  } catch (err: any) {
    console.error(`[argo] updateArgoCDApp failed for ${appName}:`, err.message);
    return false;
  }
}

export async function readSecretData(namespace: string, name: string): Promise<Record<string, string>> {
  const existing: any = await coreApi.readNamespacedSecret({ name, namespace });
  const secret = existing.body || existing;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(secret.data || {})) {
    out[k] = Buffer.from(String(v), 'base64').toString('utf8');
  }
  return out;
}

export async function patchSecretData(namespace: string, name: string, data: Record<string, string>): Promise<void> {
  const existing: any = await coreApi.readNamespacedSecret({ name, namespace });
  const secret = existing.body || existing;
  secret.data = secret.data || {};
  for (const [k, v] of Object.entries(data)) {
    secret.data[k] = Buffer.from(v, 'utf8').toString('base64');
  }
  await coreApi.replaceNamespacedSecret({ name, namespace, body: secret });
}

export async function upsertSecretData(namespace: string, name: string, data: Record<string, string>): Promise<void> {
  try {
    await patchSecretData(namespace, name, data);
  } catch {
    await coreApi.createNamespacedSecret({
      namespace,
      body: {
        apiVersion: 'v1',
        kind: 'Secret',
        metadata: { name, namespace },
        type: 'Opaque',
        stringData: data,
      },
    });
  }
}

export async function deleteSecret(namespace: string, name: string): Promise<void> {
  try {
    await coreApi.deleteNamespacedSecret({ name, namespace });
  } catch {
    // already gone
  }
}

export { deploymentRestartJsonPatch } from './deployment-restart-patch';

export async function restartNamedDeployment(namespace: string, name: string): Promise<void> {
  const restartedAt = new Date().toISOString();
  const headers = { 'Content-Type': 'application/json-patch+json' };
  try {
    await appsApi.patchNamespacedDeployment(
      {
        name,
        namespace,
        body: deploymentRestartJsonPatch(restartedAt),
      } as any,
      { headers } as any,
    );
  } catch {
    // annotations map may be missing — add the whole object
    await appsApi.patchNamespacedDeployment(
      {
        name,
        namespace,
        body: deploymentRestartAnnotationsPatch(restartedAt),
      } as any,
      { headers } as any,
    );
  }
}


/** Immutable project and full branch identity avoid shared-preview collisions. */
export function previewResourceName(projectId: string, branch: string): string {
  return `preview-${createHash('sha256').update(projectId).digest('hex').slice(0, 16)}-${createHash('sha256').update(branch).digest('hex').slice(0, 16)}`;
}

export async function operateProjectWorkloads(namespace: string, appName: string, operation: 'restart' | 'scale' | 'terminate', replicas?: number, sourceBuild = false): Promise<void> {
  if (!namespace || ['default', 'platform', 'kube-system', 'preview'].includes(namespace)) throw new Error('Dedicated project namespace required');
  const response: any = await appsApi.listNamespacedDeployment({ namespace });
  const allDeployments = (response.body || response).items || [];
  const deployments = sourceBuild ? allDeployments.filter((d: any) => d.metadata?.name === appName) : allDeployments;
  if (!deployments.length) throw new Error('No deployments found in project namespace');
  if (operation === 'scale' && !sourceBuild) {
    const customApi = kc.makeApiClient(k8s.CustomObjectsApi);
    const response: any = await customApi.getNamespacedCustomObject({ group: 'argoproj.io', version: 'v1alpha1', namespace: 'argocd', plural: 'applications', name: appName });
    const app = response.body || response;
    // Keep Argo self-healing from immediately undoing the requested manual scale.
    app.spec.ignoreDifferences = [...(app.spec.ignoreDifferences || []),
      { group: 'apps', kind: 'Deployment', namespace, jsonPointers: ['/spec/replicas'] }];
    app.spec.syncPolicy = app.spec.syncPolicy || {};
    app.spec.syncPolicy.syncOptions = Array.from(new Set([...(app.spec.syncPolicy.syncOptions || []), 'RespectIgnoreDifferences=true']));
    await customApi.replaceNamespacedCustomObject({ group: 'argoproj.io', version: 'v1alpha1', namespace: 'argocd', plural: 'applications', name: appName, body: app });
  }
  if (operation === 'terminate' && !sourceBuild) {
    const customApi = kc.makeApiClient(k8s.CustomObjectsApi);
    // Delete the reconciler first so it cannot recreate the terminated workloads.
    await customApi.deleteNamespacedCustomObject({ group: 'argoproj.io', version: 'v1alpha1', namespace: 'argocd', plural: 'applications', name: appName });
  }
  for (const deployment of deployments) {
    const name = deployment.metadata.name;
    if (operation === 'restart') await restartNamedDeployment(namespace, name);
    else if (operation === 'scale') {
      await appsApi.patchNamespacedDeploymentScale({ name, namespace, body: { spec: { replicas } } } as any);
    } else await appsApi.deleteNamespacedDeployment({ name, namespace });
  }
}

/** Preview environments no longer share the legacy preview namespace. */
export function previewNamespace(projectId: string): string {
  return assignedNamespace('project', 'preview', projectId);
}
