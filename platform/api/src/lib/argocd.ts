import * as k8s from '@kubernetes/client-node';
import { loadKubeConfig } from './kube-config';

export const argoResource = { group: 'argoproj.io', version: 'v1alpha1', namespace: 'argocd', plural: 'applications' };
export function argoClient(): k8s.CustomObjectsApi {
  const kc = new k8s.KubeConfig();
  loadKubeConfig(kc);
  return kc.makeApiClient(k8s.CustomObjectsApi);
}
export function mapArgoStatus(app: any) {
  const status = app.status || {};
  const resources = Array.isArray(status.resources) ? status.resources : [];
  return {
    branch: app.spec?.source?.targetRevision || 'HEAD',
    syncStatus: status.sync?.status || 'Unknown', healthStatus: status.health?.status || 'Unknown',
    revision: status.sync?.revision || 'Unknown', sync: status.sync || {},
    syncTime: status.operationState?.finishedAt || status.reconciledAt || null,
    conditions: status.conditions || [],
    operationState: status.operationState ? {
      phase: status.operationState.phase, message: status.operationState.message,
      startedAt: status.operationState.startedAt, finishedAt: status.operationState.finishedAt,
    } : null,
    resources: {
      total: resources.length,
      synced: resources.filter((r: any) => r.status === 'Synced').length,
      outOfSync: resources.filter((r: any) => r.status === 'OutOfSync').length,
      healthy: resources.filter((r: any) => r.health?.status === 'Healthy').length,
      degraded: resources.filter((r: any) => r.health?.status === 'Degraded').length,
    },
  };
}

/** JSON Patch with resourceVersion precondition avoids replacing an operation raced by another actor. */
export async function actOnArgoApp(client: k8s.CustomObjectsApi, name: string, action: 'refresh' | 'sync', username: string) {
  const response: any = await client.getNamespacedCustomObject({ ...argoResource, name });
  const app = response.body || response;
  if (action === 'sync' && (app.operation || ['Running', 'Terminating'].includes(app.status?.operationState?.phase))) {
    const error: any = new Error('An ArgoCD operation is already in progress');
    error.statusCode = 409;
    throw error;
  }
  const patch: any[] = [{ op: 'test', path: '/metadata/resourceVersion', value: app.metadata.resourceVersion }];
  if (action === 'refresh') {
    if (!app.metadata.annotations) patch.push({ op: 'add', path: '/metadata/annotations', value: {} });
    patch.push({ op: 'add', path: '/metadata/annotations/argocd.argoproj.io~1refresh', value: 'hard' });
  } else {
    patch.push({ op: 'add', path: '/operation', value: {
      initiatedBy: { username }, sync: { revision: app.spec?.source?.targetRevision || 'HEAD' },
    } });
  }
  await client.patchNamespacedCustomObject({ ...argoResource, name, body: patch });
}

/**
 * Point an existing Cairn-managed Application at another deploy folder (`spec.source.path`).
 * Returns false when there is no such Application (it is created with the folder on the next
 * deploy) or it is not a single-source Application Cairn manages.
 */
export async function setArgoSourcePath(client: k8s.CustomObjectsApi, name: string, path: string): Promise<boolean> {
  let app: any;
  try {
    const response: any = await client.getNamespacedCustomObject({ ...argoResource, name });
    app = response.body || response;
  } catch (err: any) {
    if ((err?.code || err?.statusCode) === 404) return false;
    throw err;
  }
  const managedBy = app?.metadata?.labels?.['app.kubernetes.io/managed-by'];
  if (!['platform', 'platform-sdk'].includes(managedBy) || !app?.spec?.source || app.spec.sources) return false;
  if (app.spec.source.path === path) return true;
  await client.patchNamespacedCustomObject({ ...argoResource, name, body: [
    { op: 'test', path: '/metadata/resourceVersion', value: app.metadata.resourceVersion },
    { op: 'add', path: '/spec/source/path', value: path },
  ] });
  return true;
}

/**
 * Merge-patch body that asks Argo CD to sync an Application now (sets `.operation`).
 */
export function argoSyncOperationPatch(revision: string, username = 'platform-ui') {
  return {
    operation: {
      initiatedBy: { username },
      sync: {
        revision: revision || 'HEAD',
        syncStrategy: { apply: { force: false } },
      },
    },
  };
}

/**
 * Trigger a sync of `appName`. The body is an object, so it must go out as
 * application/merge-patch+json: client-node 1.x sends patch calls as
 * application/json-patch+json by default, and the API server rejects an object
 * body there (it expects a JSON Patch array).
 */
export async function triggerArgoSync(client: k8s.CustomObjectsApi, appName: string, revision: string, username = 'platform-ui'): Promise<void> {
  await client.patchNamespacedCustomObject(
    { ...argoResource, name: appName, body: argoSyncOperationPatch(revision, username) },
    k8s.setHeaderOptions('Content-Type', k8s.PatchStrategy.MergePatch),
  );
}
