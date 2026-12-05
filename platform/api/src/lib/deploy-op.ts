import { applySourceWorkload, sourceWorkloadReady } from './source-deploy';
import { releaseVersion } from './release-version';
import { injectRelease } from './release-workloads';
import * as k8s from '@kubernetes/client-node';
import { MoreThan, Not } from 'typeorm';
import { getDb } from '../config/database';
import { Deployment, DeploymentStatus } from '../entities/Deployment';
import { Environment, EnvironmentName } from '../entities/Environment';
import { Project } from '../entities/Project';
import { argoAppName, deployK8sPreview, ensureAndSyncArgoApp, ensureProjectIngress, previewNamespace, previewResourceName } from './k8s';
import { diagnoseWorkloads } from './workload-diagnosis';
import { syncProjectRepoCredential } from './argocd-repo-creds';
import { reportNamespaceBaseline } from './namespace-backfill';
import { ensureProjectNamespace } from './namespace-baseline';
import { defineOperation } from './operations';
import { loadKubeConfig } from './kube-config';
import { applyEnvironmentAutoscaling } from './autoscaling-k8s';
import { ensureEnvironmentSecrets } from './env-secrets';

export const DEPLOY_OPERATION = 'deployment.deploy';

/**
 * Later deployments of the same environment. Excludes the deployment itself: PostgreSQL stores
 * created_at with microseconds while the loaded Date has milliseconds, so a plain "created after"
 * comparison also matches the row it was loaded from.
 */
export function newerDeploymentWhere(dep: { id: string; environmentId: string | null; createdAt: Date }) {
  return { environmentId: dep.environmentId as string, createdAt: MoreThan(dep.createdAt), id: Not(dep.id) };
}

/** Non-secret state of a deploy (visible via GET /operations/:id). */
type DeployState = {
  deploymentId: string;
  preview?: boolean;
  source?: boolean;
  appName?: string;
  destNs?: string;
  host?: string;
};

async function load(deploymentId: string) {
  const ds = await getDb();
  const dep = await ds.getRepository(Deployment).findOne({ where: { id: deploymentId } });
  if (!dep) throw new Error('Deployment not found');
  const project = await ds.getRepository(Project).findOne({ where: { id: dep.projectId } });
  if (!project) throw new Error('Project not found');
  if (project.isActive === false || project.deletedAt) throw new Error('Project is deleted or being deleted');
  const env = dep.environmentId
    ? await ds.getRepository(Environment).findOne({ where: { id: dep.environmentId, projectId: dep.projectId } })
    : null;
  if (!env) throw new Error('Deployment environment not found');
  return { ds, dep, project, env };
}

function kubeConfig(): k8s.KubeConfig {
  const kc = new k8s.KubeConfig();
  loadKubeConfig(kc);
  return kc;
}

const POLL_INTERVAL_MS = 5000;
const POLL_ATTEMPTS = 36;

/** Polls (5 s apart) for the app's Service after an Argo CD sync before the deploy fails. */
const SERVICE_WAIT_ATTEMPTS = 12;
/** Label that marks the Service the Ingress routes to when the name does not match. */
export const INGRESS_SERVICE_LABEL = 'platform.io/ingress';

/** Service names the Ingress looks for, in order of preference. */
export function appServiceNames(projectName: string, appName: string): string[] {
  const slug = projectName.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/--+/g, '-').replace(/^-|-$/g, '');
  // sdk-demo: the Service of the bundled example app (examples/sdk-demo/k8s).
  return [...new Set([projectName, slug, appName, 'sdk-demo'].filter(Boolean))];
}

/**
 * The app's Service: one labelled platform.io/ingress=true, else the first expected name, else
 * the only Service in the namespace. Port: the one named http, else the first. Null when no
 * Service qualifies (never a guessed name).
 */
export function selectAppService(services: any[], expectedNames: string[]): { name: string; port: number } | null {
  const named = (name: string) => services.find(s => s.metadata?.name === name);
  const svc = services.find(s => s.metadata?.labels?.[INGRESS_SERVICE_LABEL] === 'true')
    || expectedNames.map(named).find(Boolean)
    || (services.length === 1 ? services[0] : undefined);
  if (!svc?.metadata?.name) return null;
  const ports: any[] = svc.spec?.ports || [];
  const port = (ports.find(p => p.name === 'http') || ports[0])?.port;
  return { name: svc.metadata.name, port: Number(port) || 80 };
}

export function missingServiceMessage(namespace: string, gitPath: string, expected: string[], found: any[], readError = ''): string {
  const names = found.map(s => s.metadata?.name).filter(Boolean);
  const seen = readError ? `the Services could not be listed (${readError})`
    : names.length ? `found ${names.length} Service${names.length === 1 ? "" : "s"} (${names.join(', ')}) but none matches` : 'found no Service';
  return `No Service to route the app's domain to in namespace ${namespace}: ${seen}. `
    + `Add a Service to the manifests in ${gitPath} named ${expected.map(n => `"${n}"`).join(' or ')}, `
    + `or label the app's Service ${INGRESS_SERVICE_LABEL}: "true".`;
}

/** A rollout that cannot become ready without a change (image, credential, manifest). */
export class WorkloadProblemError extends Error {}

/**
 * Fails a rollout once the same fatal problem was seen on `confirmations` consecutive polls, so a
 * single transient pull error does not fail a deploy that would recover on the next retry.
 */
export function workloadProblemTracker(confirmations = 3, diagnose: typeof diagnoseWorkloads = diagnoseWorkloads) {
  let last: string | null = null;
  let seen = 0;
  return {
    async check(namespace: string, name?: string): Promise<void> {
      const problem = await diagnose(namespace, name);
      if (!problem) { last = null; seen = 0; return; }
      seen = problem === last ? seen + 1 : 1;
      last = problem;
      if (seen >= confirmations) throw new WorkloadProblemError(problem);
    },
  };
}

/**
 * A deploy as explicit steps (all idempotent: Argo CD sync and Ingress apply converge):
 *  1. apply         preview workload, or Argo CD Application sync + Ingress
 *  2. wait-healthy  poll Argo CD until Synced/Healthy (3 min)
 *  3. finalize      mark the deployment deployed; e-mail + ClickUp via the outbox
 * On failure the deployment is marked failed and a failure e-mail is queued (outbox).
 * After an API restart the leader resumes the deploy unless a newer deployment of the same
 * environment exists, in which case it is failed as superseded (no stale re-sync).
 */
export const deployOperation = defineOperation<DeployState>({
  type: DEPLOY_OPERATION,
  resume: 'continue',
  // A rollout interrupted twice (API killed mid-step) is failed, never left pending (#19).
  maxAttempts: 2,
  summarize: (s) => ({ deploymentId: s.deploymentId, appName: s.appName ?? null, namespace: s.destNs ?? null }),
  async onFailed(ctx, error) {
    try {
      const ds = await getDb();
      const repo = ds.getRepository(Deployment);
      const dep = await repo.findOne({ where: { id: ctx.state.deploymentId } });
      if (!dep) return;
      if ([DeploymentStatus.PENDING, DeploymentStatus.BUILDING, DeploymentStatus.DEPLOYING].includes(dep.status)) {
        dep.status = DeploymentStatus.FAILED;
        dep.metadata = { ...(dep.metadata || {}), error: error.replace(/^[a-z-]+: /, '') || 'Unknown deployment failure', operationId: ctx.operationId };
        await repo.save(dep);
      }
      const project = await ds.getRepository(Project).findOne({ where: { id: dep.projectId } });
      const env = dep.environmentId ? await ds.getRepository(Environment).findOne({ where: { id: dep.environmentId } }) : null;
      ctx.emit('deploy.email', {
        success: false,
        projectName: project?.name || '',
        environment: env?.name || dep.branch,
        version: dep.version,
        error: String(dep.metadata?.error || error),
      });
    } catch (err: any) {
      console.error('[deploy] could not record failure:', err?.message || err);
    }
  },
  steps: [
    {
      name: 'apply',
      async run(ctx) {
        const { ds, dep, project, env } = await load(ctx.state.deploymentId);
        const repo = ds.getRepository(Deployment);
        if (ctx.resumed && dep.environmentId) {
          const newer = await repo.findOne({ where: newerDeploymentWhere(dep) });
          if (newer) throw new Error(`superseded by deployment ${newer.id}`);
        }
        // Namespace isolation baseline (#22): labels, PSA, NetworkPolicies, quota, LimitRange.
        const target = env.name === EnvironmentName.PREVIEW ? { name: 'preview', namespace: previewNamespace(project.id) } : env;
        await ensureProjectNamespace(project.id, target);
        const baselineReport = await reportNamespaceBaseline(project.id, target);
        const namespaceWarnings = baselineReport.warnings.flatMap((w) => w.warnings.map((message) => `${w.pod}: ${message}`));
        if (baselineReport.desired.namespace.metadata.labels['pod-security.kubernetes.io/enforce'] !== 'restricted') {
          namespaceWarnings.unshift('PSA restricted is in warn/audit mode; enforcement awaits administrator migration.');
        }
        // cairn-sdk (PLATFORM_URL + an environment-bound SDK token) and cairn-registry (the
        // project's pull credential, also listed on the default ServiceAccount). Never fatal.
        const secrets = await ensureEnvironmentSecrets(project.id, { id: env.id, name: String(env.name), namespace: target.namespace, projectName: project.name }, target.namespace);
        const secretWarnings = secrets.warnings;
        dep.metadata = { ...(dep.metadata || {}), namespaceWarnings, ...(secretWarnings.length ? { secretWarnings } : {}) };
        for (const warning of [...namespaceWarnings, ...secretWarnings]) console.warn(`[deploy:${dep.id}] ${warning}`);
        if (namespaceWarnings.length) ctx.setOutput({ namespaceWarnings: namespaceWarnings.length });
        ctx.setOutput({ sdkSecret: secrets.sdk ?? 'error', registrySecret: secrets.registry ?? 'error' });

        dep.status = DeploymentStatus.BUILDING;
        await repo.save(dep);
        dep.status = DeploymentStatus.DEPLOYING;
        await repo.save(dep);

        if (dep.metadata?.sourceBuild) {
          const name = `source-${env.id}`;
          if (env.namespace !== target.namespace) { env.namespace = target.namespace; await ds.getRepository(Environment).save(env); }
          await applySourceWorkload(env.namespace, name, dep.imageTag, project.id, String(env.name), releaseVersion(dep));
          ctx.state.source = true; ctx.state.appName = name; ctx.state.destNs = env.namespace;
          if (env.domain) await ensureProjectIngress({ projectId: project.id, environmentName: String(env.name),
            name, namespace: env.namespace, host: env.domain, serviceName: name, servicePort: 80 });
          return;
        }

        if (env.name === EnvironmentName.PREVIEW) {
          ctx.state.preview = true;
          const ok = await deployK8sPreview(project.name, dep.branch, dep.imageTag, project.id, releaseVersion(dep));
          if (!ok) throw new Error('Preview deployment failed to apply or timeout occurred.');
          // Recorded so terminate/decay find the preview (they require its resource identity).
          ctx.state.appName = previewResourceName(project.id, dep.branch);
          ctx.state.destNs = target.namespace;
          dep.metadata = { ...(dep.metadata || {}), previewResourceName: ctx.state.appName, previewNamespace: target.namespace };
          await repo.save(dep);
          return;
        }

        if (!project.repositoryUrl) {
          throw new Error('Set project repositoryUrl (GitHub/GitLab) to pull & deploy via ArgoCD.');
        }
        const appName = env.namespace || argoAppName(project.name, String(env.name), project.id);
        const destNs = env.namespace || argoAppName(project.name, String(env.name), project.id);
        const gitPath =
          (ctx.input.gitPath as string) ||
          (dep.metadata as any)?.gitPath ||
          (project.repositoryUrl.includes('server-automation') ? 'examples/sdk-demo/k8s' : 'k8s');
        const revision = dep.commitSha && dep.commitSha !== 'unknown' ? dep.commitSha : (dep.branch || 'HEAD');

        // Private GitHub repositories: give Argo CD the App credential before it clones.
        await syncProjectRepoCredential(project);
        const argo = await ensureAndSyncArgoApp({
          projectId: project.id, environmentName: String(env.name),
          appName,
          repoURL: project.repositoryUrl,
          path: gitPath,
          targetRevision: revision,
          namespace: destNs,
          imageTag: dep.imageTag,
        });
        if (!argo.ok) throw new Error(argo.error || 'Failed to create/sync ArgoCD Application');
        ctx.state.appName = appName;
        ctx.state.destNs = destNs;

        // The Service the Ingress routes to. Argo CD applies the manifests asynchronously, so a
        // first deploy may not have it yet: wait for it, then fail with what was expected instead
        // of routing to a made-up Service name.
        const core = kubeConfig().makeApiClient(k8s.CoreV1Api);
        const expected = appServiceNames(project.name, appName);
        let found: any[] = [];
        let picked: { name: string; port: number } | null = null;
        let readError = '';
        for (let attempt = 0; attempt < SERVICE_WAIT_ATTEMPTS && !picked; attempt++) {
          if (attempt) await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));
          try {
            const svcs: any = await core.listNamespacedService({ namespace: destNs });
            found = (svcs.body || svcs).items || [];
            readError = '';
            picked = selectAppService(found, expected);
          } catch (e: any) { readError = e?.message || String(e); }
        }
        if (!picked) throw new Error(missingServiceMessage(destNs, gitPath, expected, found, readError));
        const serviceName = picked.name;

        const host = env.domain || `${appName}.${project.domain || process.env.DOMAIN || 'sslip.io'}`;
        ctx.state.host = host;
        await ensureProjectIngress({
          projectId: project.id, environmentName: String(env.name),
          name: appName, namespace: destNs, host, serviceName, servicePort: picked.port,
        });
        ctx.setOutput({ appName, namespace: destNs, revision, host });
      },
    },
    {
      name: 'wait-healthy',
      async run(ctx) {
        const problems = workloadProblemTracker();
        // Source and preview workloads: one Deployment the API applied itself.
        if (ctx.state.source || (ctx.state.preview && ctx.state.appName)) {
          for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt++) {
            if (await sourceWorkloadReady(ctx.state.destNs!, ctx.state.appName!)) return;
            await problems.check(ctx.state.destNs!, ctx.state.appName);
            await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));
          }
          const reason = await diagnoseWorkloads(ctx.state.destNs!, ctx.state.appName);
          throw new Error(`${ctx.state.preview ? 'Preview' : 'Source'} workload did not become ready within 3 minutes${reason ? `: ${reason}` : '; check the application logs and that it listens on $PORT (8080)'}`);
        }
        if (ctx.state.preview) {
          // Operations started before previews recorded their resource name.
          ctx.setOutput({ note: 'preview workload applied synchronously' });
          return;
        }
        const customApi = kubeConfig().makeApiClient(k8s.CustomObjectsApi);
        let lastError = '';
        for (let attempt = 1; attempt <= POLL_ATTEMPTS; attempt++) {
          await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
          try {
            const appResponse: any = await customApi.getNamespacedCustomObject({
              group: 'argoproj.io', version: 'v1alpha1', namespace: 'argocd',
              plural: 'applications', name: ctx.state.appName!,
            });
            const status = (appResponse.body || appResponse).status || {};
            const sync = status.sync?.status;
            const health = status.health?.status;
            ctx.setOutput({ sync, health, polls: attempt });
            if (sync === 'Synced' && health === 'Healthy') return;
            // Pods that cannot start (image pull, runAsNonRoot, admission) fail the deploy with
            // the reason instead of passing as "Progressing" below.
            await problems.check(ctx.state.destNs!);
            // Manifest applied; pods still coming up — treat as success for history UX
            if (sync === 'Synced' && health === 'Progressing' && attempt >= 6) return;
            if (health === 'Degraded' || sync === 'Failed') {
              const reason = await diagnoseWorkloads(ctx.state.destNs!);
              throw new Error(`ArgoCD health=${health} sync=${sync}${reason ? `: ${reason}` : ''}`);
            }
          } catch (pollErr: any) {
            if (/^ArgoCD health=/.test(pollErr?.message || '') || pollErr instanceof WorkloadProblemError) throw pollErr;
            lastError = pollErr?.message || String(pollErr);
          }
        }
        throw new Error(lastError || 'ArgoCD sync timed out after 3 minutes.');
      },
    },
    {
      name: 'finalize',
      async run(ctx) {
        const { ds, dep, project, env } = await load(ctx.state.deploymentId);
        // Keep the original three-step operation layout so interrupted pre-upgrade operations can resume.
        // Source workloads carry the release metadata from the apply step (sourceWorkload).
        if (!ctx.state.preview && !ctx.state.source) await injectRelease(env.namespace, project.id, releaseVersion(dep));
        if (env.autoscaling?.enabled) await applyEnvironmentAutoscaling(env, env.autoscaling);
        dep.status = DeploymentStatus.DEPLOYED;
        dep.deployedAt = dep.deployedAt || new Date();
        if (env.domain) {
          dep.previewUrl = `https://${env.domain}`;
          dep.metadata = { ...(dep.metadata || {}), liveUrl: `https://${env.domain}` };
        }
        dep.metadata = { ...(dep.metadata || {}), operationId: ctx.operationId };
        await ds.getRepository(Deployment).save(dep);

        if (dep.metadata?.rollbackFrom) {
          await ds.getRepository(Deployment).update(String(dep.metadata.rollbackFrom), { status: DeploymentStatus.ROLLED_BACK, terminatedAt: dep.deployedAt });
        }
        ctx.emit('deploy.marker', { deploymentId: dep.id });
        ctx.emit('deploy.email', {
          success: true,
          projectName: project.name,
          environment: env.name || dep.branch,
          version: dep.version,
          url: dep.previewUrl || `https://${env.domain || project.name}`,
          commitSha: dep.commitSha,
        });
        if (dep.clickupTaskId) {
          ctx.emit('deploy.clickup', {
            clickupTaskId: dep.clickupTaskId,
            deploymentId: dep.id,
            projectId: project.id,
            projectName: project.name,
            branch: dep.branch,
            url: dep.previewUrl || `https://${env.domain}`,
            commit: (dep.commitSha || '').substring(0, 7),
          });
        }
      },
    },
  ],
});
