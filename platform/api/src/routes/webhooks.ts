import { BuildProviderUnavailableError, PushBuildResult, buildsEnabled, queuePushBuilds } from '../lib/build-op';
import { explainIgnoredPush, recordIgnoredPush } from '../lib/push-decision';
import { Router, Request, Response } from 'express';
import { getDb } from '../config/database';
import { Project } from '../entities/Project';
import { Deployment, DeploymentStatus } from '../entities/Deployment';
import { triggerPipeline } from '../lib/gitlab';
import { postComment, formatPreviewComment, extractTaskId } from '../lib/clickup';
import { generatePreviewUrl } from '../lib/preview';
import { deployK8sPreview, terminateK8sPreview, previewResourceName } from '../lib/k8s';
import { githubWebhookSecrets, handleInstallationWebhook, verifyHubSignature } from '../lib/github-app';
import { gitlabWebhookSecrets, verifyGitlabTokenAgainst } from '../lib/gitlab-app';
import { claimWebhookDelivery, releaseWebhookDelivery, webhookDeliveryId, WebhookProvider } from '../lib/webhook-dedupe';
import { repositoryKey } from '../lib/repository-binding';
import { requestAllRepoCredentialsSync } from '../lib/argocd-repo-creds';

/** The active project linked to a repository; the key is unique across active projects. */
async function projectForRepository(url: unknown): Promise<Project | null> {
  const key = repositoryKey(typeof url === 'string' ? url : null);
  if (!key) return null;
  return (await getDb()).getRepository(Project).findOne({ where: { repositoryKey: key, isActive: true } });
}

/**
 * Skip provider retries of a delivery that was already processed (issue #23).
 * Returns true when the request was answered as a duplicate. A delivery whose processing
 * ends in an error response is forgotten again so the provider's retry is processed.
 */
async function answeredAsDuplicate(provider: WebhookProvider, req: Request, res: Response, event: string | undefined): Promise<boolean> {
  const deliveryId = webhookDeliveryId(provider, req);
  if (!deliveryId) return false;
  if (!(await claimWebhookDelivery(provider, deliveryId, event))) {
    res.status(200).json({ success: true, duplicate: true, message: 'Duplicate delivery ignored' });
    return true;
  }
  res.on('finish', () => {
    if (res.statusCode >= 400) void releaseWebhookDelivery(provider, deliveryId);
  });
  return false;
}

/** #35: accepts the GitHub App's webhook secret (stored encrypted) and the legacy env secret. */
async function verifyGitHubSignature(payload: unknown, signature: string | undefined): Promise<boolean> {
  return verifyHubSignature(payload, signature, await githubWebhookSecrets());
}

/** #35: accepts the secret created by the automated GitLab connect and the legacy env secret. */
async function verifyGitLabToken(token: string | undefined): Promise<boolean> {
  return verifyGitlabTokenAgainst(token, await gitlabWebhookSecrets());
}

/** Source-build environments never fall through to the legacy flow, even when a push is rejected. */
function pushBuildResponse(result: PushBuildResult) {
  if (result === 'queued') return { success: true, message: 'Source build queued' };
  if (result === 'limited') return { success: false, message: 'Source build not queued: project build queue is full' };
  if (result === 'superseded') return { success: true, message: 'Source build skipped: a newer commit exists on the linked branch' };
  if (result === 'unapproved') return { success: false, message: 'Source build not queued: a platform administrator has not approved this repository' };
  return { success: false, message: 'Source build rejected: commit is not on the linked branch' };
}

/**
 * A push to main/master that no source build picked up. No deployment row is created: nothing
 * would ever build or roll it out (such rows used to stay Pending forever with a made-up image).
 */
async function ignoredMainPush(project: Project, provider: string, branch: string, commit: string) {
  const reason = await explainIgnoredPush(project, branch, buildsEnabled());
  await recordIgnoredPush(project, provider, branch, commit, reason);
  return { success: true, deployed: false, message: `Push received, not deployed: ${reason}` };
}

const router = Router();

router.post('/webhooks/github', async (req: Request, res: Response) => {
  try {
    const signature = req.headers['x-hub-signature-256'] as string | undefined;
    const rawBody = (req as any).rawBody;

    if (!(await verifyGitHubSignature(rawBody, signature))) {
      return res.status(401).json({ error: 'Invalid signature' });
    }

    const event = req.headers['x-github-event'] as string;
    const payload = req.body;
    if (await answeredAsDuplicate('github', req, res, event)) return;

    if (event === 'ping') return res.json({ success: true, message: 'pong' });
    // GitHub App installation lifecycle (#35): keep installations -> repositories in sync.
    if (event === 'installation' || event === 'installation_repositories') {
      const result = await handleInstallationWebhook(event, payload);
      // Argo CD repository credentials follow the installation's repositories.
      if (result.handled) requestAllRepoCredentialsSync();
      return res.json({ success: true, ...result });
    }

    if (event === 'push') {
      const branch = (payload.ref || '').replace('refs/heads/', '');
      const repoUrl = payload.repository?.clone_url || '';
      const ds = await getDb();
      const project = await projectForRepository(repoUrl);

      if (!project) return res.json({ success: false, message: 'No matching project' });

      if (payload.deleted || !String(payload.ref).startsWith('refs/heads/')) return res.json({ success: true, message: 'Ref ignored' });
      const commitSha = payload.after || 'unknown';
      const sourceBuild = await queuePushBuilds(project, branch, commitSha);
      if (sourceBuild !== 'none') return res.json(pushBuildResponse(sourceBuild));

      if (branch === 'main' || branch === 'master') {
        // No source build runs for this push: record why instead of a deployment that never runs.
        const ignored = await ignoredMainPush(project, 'github', branch, commitSha);
        await triggerPipeline(project.id, branch); // legacy external CI hook; no-op without a GitLab token
        return res.json(ignored);
      }

      const previewUrl = generatePreviewUrl(branch);
      const deployment = ds.getRepository(Deployment).create({
        projectId: project.id,
        branch,
        commitSha,
        version: `preview-${Date.now()}`,
        imageTag: `${project.name}:${branch}`,
        status: DeploymentStatus.BUILDING,
        previewUrl,
      });
      await ds.getRepository(Deployment).save(deployment);

      const taskId = extractTaskId(branch);
      if (taskId) {
        const comment = await formatPreviewComment({ project: project.name, branch, url: previewUrl, commit: commitSha });
        await postComment(taskId, comment);
      }

      if (project.clickupListId) {
        await triggerPipeline(project.id, branch);
      }

      // Deploy preview environment via K8s
      try {
        if (!await deployK8sPreview(project.name, branch, `${project.name}:${branch}`, project.id)) throw new Error('Preview deployment failed');
        deployment.status = DeploymentStatus.DEPLOYED;
        deployment.deployedAt = new Date();
        await ds.getRepository(Deployment).save(deployment);
      } catch (err: any) {
        console.error(`[webhook] Preview deploy failed for ${branch}: ${err.message}`);
        deployment.status = DeploymentStatus.FAILED;
        await ds.getRepository(Deployment).save(deployment);
      }

      return res.json({ success: true, message: 'Preview deploy triggered', previewUrl });
    }

    if (event === 'pull_request') {
      const action = payload.action;
      const pr = payload.pull_request;
      if (!pr) return res.json({ success: true, message: 'Ignored PR event' });

      const branch = pr.head?.ref || '';
      const repoUrl = pr.base?.repo?.clone_url || '';
      const ds = await getDb();
      const project = await projectForRepository(repoUrl);

      if (!project) return res.json({ success: false, message: 'No matching project' });

      if (action === 'closed' && !pr.merged) {
        const projectSlug = project.name.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/--+/g, '-').replace(/^-|-$/g, '');
        const previewUrl = generatePreviewUrl(branch, projectSlug, undefined, project.id);
        const deployment = await ds.getRepository(Deployment).findOne({
          where: { projectId: project.id, branch, previewUrl },
          order: { createdAt: 'DESC' },
        });
        if (deployment) {
          if (!await terminateK8sPreview(branch, project.id, deployment.metadata?.previewResourceName as string | undefined)) throw new Error('Preview termination failed');
          deployment.status = DeploymentStatus.TERMINATED;
          deployment.terminatedAt = new Date();
          await ds.getRepository(Deployment).save(deployment);
        }
        return res.json({ success: true, message: 'Preview terminated' });
      }

      if (action === 'opened' || action === 'synchronize') {
        const commitSha = pr.head?.sha || 'unknown';
        const projectSlug = project.name.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/--+/g, '-').replace(/^-|-$/g, '');
        const previewUrl = generatePreviewUrl(branch, projectSlug, undefined, project.id);
        const deployment = ds.getRepository(Deployment).create({
          projectId: project.id,
          branch,
          commitSha,
          version: `preview-${Date.now()}`,
          imageTag: `${project.name}:${branch}`,
          status: DeploymentStatus.BUILDING,
          previewUrl,
          metadata: { previewResourceName: previewResourceName(project.id, branch), prNumber: pr.number, prTitle: pr.title },
        });
        await ds.getRepository(Deployment).save(deployment);
        await triggerPipeline(project.id, branch);

        // Deploy preview environment via K8s
        try {
          if (!await deployK8sPreview(project.name, branch, `${project.name}:${branch}`, project.id)) throw new Error('Preview deployment failed');
          deployment.status = DeploymentStatus.DEPLOYED;
          deployment.deployedAt = new Date();
          await ds.getRepository(Deployment).save(deployment);
        } catch (err: any) {
          console.error(`[webhook] PR preview deploy failed for ${branch}: ${err.message}`);
          deployment.status = DeploymentStatus.FAILED;
          await ds.getRepository(Deployment).save(deployment);
        }

        return res.json({ success: true, message: 'PR preview triggered', previewUrl });
      }
    }

    return res.json({ success: true, message: 'Event ignored' });
  } catch (err: any) {
    // 5xx releases the delivery claim so the provider's redelivery is processed.
    if (err instanceof BuildProviderUnavailableError) return res.status(503).json({ error: err.message });
    return res.status(400).json({ error: err.message });
  }
});

router.post('/webhooks/gitlab', async (req: Request, res: Response) => {
  try {
    const token = req.headers['x-gitlab-token'] as string | undefined;
    if (!(await verifyGitLabToken(token))) {
      return res.status(401).json({ error: 'Invalid token' });
    }

    const event = req.headers['x-gitlab-event'] as string;
    const payload = req.body;
    if (await answeredAsDuplicate('gitlab', req, res, event)) return;

    if (event === 'Push Hook') {
      const branch = (payload.ref || '').replace('refs/heads/', '');
      const repoUrl = payload.project?.http_url || payload.project?.clone_url || '';
      const ds = await getDb();
      const project = await projectForRepository(repoUrl);

      if (!project) return res.json({ success: false, message: 'No matching project' });

      if (!String(payload.ref).startsWith('refs/heads/') || /^0+$/.test(payload.after || '')) return res.json({ success: true, message: 'Ref ignored' });
      const commitSha = payload.after || payload.checkout_sha || 'unknown';
      const sourceBuild = await queuePushBuilds(project, branch, commitSha);
      if (sourceBuild !== 'none') return res.json(pushBuildResponse(sourceBuild));

      if (branch === 'main' || branch === 'master') {
        // No source build runs for this push: record why instead of a deployment that never runs.
        const ignored = await ignoredMainPush(project, 'gitlab', branch, commitSha);
        await triggerPipeline(project.id, branch); // legacy external CI hook; no-op without a GitLab token
        return res.json(ignored);
      }

      const projectSlug = project.name.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/--+/g, '-').replace(/^-|-$/g, '');
      const previewUrl = generatePreviewUrl(branch, projectSlug, undefined, project.id);
      const deployment = ds.getRepository(Deployment).create({
        projectId: project.id,
        branch,
        commitSha,
        version: `preview-${Date.now()}`,
        imageTag: `${project.name}:${branch}`,
        status: DeploymentStatus.BUILDING,
        previewUrl,
      });
      await ds.getRepository(Deployment).save(deployment);

      const taskId = extractTaskId(branch);
      if (taskId) {
        const comment = await formatPreviewComment({ project: project.name, branch, url: previewUrl, commit: commitSha });
        await postComment(taskId, comment);
      }

      await triggerPipeline(project.id, branch);

      // Deploy preview environment via K8s
      try {
        if (!await deployK8sPreview(project.name, branch, `${project.name}:${branch}`, project.id)) throw new Error('Preview deployment failed');
        deployment.status = DeploymentStatus.DEPLOYED;
        deployment.deployedAt = new Date();
        await ds.getRepository(Deployment).save(deployment);
      } catch (err: any) {
        console.error(`[webhook] Preview deploy failed for ${branch}: ${err.message}`);
        deployment.status = DeploymentStatus.FAILED;
        await ds.getRepository(Deployment).save(deployment);
      }

      return res.json({ success: true, message: 'Preview deploy triggered', previewUrl });
    }

    if (event === 'Merge Request Hook') {
      const action = payload.object_attributes?.action;
      const mr = payload.object_attributes;
      if (!mr) return res.json({ success: true, message: 'Ignored MR event' });

      const branch = mr.source_branch || '';
      const repoUrl = payload.project?.http_url || payload.project?.clone_url || '';
      const ds = await getDb();
      const project = await projectForRepository(repoUrl);

      if (!project) return res.json({ success: false, message: 'No matching project' });

      if (action === 'close' || action === 'merge') {
        const projectSlug = project.name.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/--+/g, '-').replace(/^-|-$/g, '');
        const previewUrl = generatePreviewUrl(branch, projectSlug, undefined, project.id);
        const deployment = await ds.getRepository(Deployment).findOne({
          where: { projectId: project.id, branch, previewUrl },
          order: { createdAt: 'DESC' },
        });
        if (deployment) {
          if (!await terminateK8sPreview(branch, project.id, deployment.metadata?.previewResourceName as string | undefined)) throw new Error('Preview termination failed');
          deployment.status = action === 'merge' ? DeploymentStatus.DEPLOYED : DeploymentStatus.TERMINATED;
          deployment.terminatedAt = new Date();
          await ds.getRepository(Deployment).save(deployment);
        }
        return res.json({ success: true, message: `Preview ${action === 'merge' ? 'merged' : 'terminated'}` });
      }

      if (action === 'open' || action === 'update') {
        const commitSha = mr.last_commit?.id || 'unknown';
        const projectSlug = project.name.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/--+/g, '-').replace(/^-|-$/g, '');
        const previewUrl = generatePreviewUrl(branch, projectSlug, undefined, project.id);
        const deployment = ds.getRepository(Deployment).create({
          projectId: project.id,
          branch,
          commitSha,
          version: `mr-${mr.iid}-${Date.now()}`,
          imageTag: `${project.name}:${branch}`,
          status: DeploymentStatus.BUILDING,
          previewUrl,
          metadata: { previewResourceName: previewResourceName(project.id, branch), mrNumber: mr.iid, mrTitle: mr.title },
        });
        await ds.getRepository(Deployment).save(deployment);
        await triggerPipeline(project.id, branch);

        // Deploy preview environment via K8s
        try {
          if (!await deployK8sPreview(project.name, branch, `${project.name}:${branch}`, project.id)) throw new Error('Preview deployment failed');
          deployment.status = DeploymentStatus.DEPLOYED;
          deployment.deployedAt = new Date();
          await ds.getRepository(Deployment).save(deployment);
        } catch (err: any) {
          console.error(`[webhook] MR preview deploy failed for ${branch}: ${err.message}`);
          deployment.status = DeploymentStatus.FAILED;
          await ds.getRepository(Deployment).save(deployment);
        }

        return res.json({ success: true, message: 'MR preview triggered', previewUrl });
      }
    }

    return res.json({ success: true, message: 'Event ignored' });
  } catch (err: any) {
    // 5xx releases the delivery claim so the provider's redelivery is processed.
    if (err instanceof BuildProviderUnavailableError) return res.status(503).json({ error: err.message });
    return res.status(400).json({ error: err.message });
  }
});

export default router;
