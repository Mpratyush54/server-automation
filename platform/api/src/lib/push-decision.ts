import { getDb } from '../config/database';
import { AuditLog } from '../entities/AuditLog';
import { Deployment, DeploymentStatus } from '../entities/Deployment';
import { Environment } from '../entities/Environment';
import { Project } from '../entities/Project';

/**
 * Pushes to a project's main branch that no source build picks up.
 *
 * Earlier versions saved a PENDING deployment for every such push (version `v-<timestamp>`,
 * image `<project>:latest`). Nothing ever built or rolled out that row, so it stayed pending
 * forever, showed an image that does not exist and offered Rollback/Restart. A push now creates a
 * deployment only when a build actually runs (`queuePushBuilds`); an ignored push is written to
 * the audit log with the reason instead.
 */

export interface PushEnvironmentView {
  name?: string;
  isActive: boolean;
  buildOnPush: boolean;
  buildBranch: string | null;
}

/** Why a push to `branch` does not build or deploy anything. */
export function ignoredPushReason(input: { buildsEnabled: boolean; branch: string; environments: PushEnvironmentView[] }): string {
  if (!input.buildsEnabled) return 'builds are turned off on this server';
  const auto = input.environments.filter(e => e.isActive && e.buildOnPush);
  if (!auto.length) return 'no environment of this project builds on push';
  const branches = [...new Set(auto.map(e => e.buildBranch).filter((b): b is string => !!b))];
  if (!branches.includes(input.branch)) {
    return branches.length
      ? `branch "${input.branch}" is not a deploy branch (deploy branches: ${branches.join(', ')})`
      : `no environment has a deploy branch set`;
  }
  return 'no build was queued for this push';
}

export async function explainIgnoredPush(project: Project, branch: string, buildsEnabled: boolean): Promise<string> {
  const environments = await (await getDb()).getRepository(Environment).find({ where: { projectId: project.id } });
  return ignoredPushReason({ buildsEnabled, branch, environments: environments || [] });
}

/** Lightweight "push received, not deployed" event; never fails the webhook. */
export async function recordIgnoredPush(project: Project, provider: string, branch: string, commit: string, reason: string): Promise<void> {
  console.log(`[webhook] ${provider} push to ${branch} for project ${project.id} not deployed: ${reason}`);
  try {
    const audit = (await getDb()).getRepository(AuditLog);
    await audit.save(audit.create({
      userId: null, action: 'webhook.push_ignored', targetType: 'project', targetId: project.id, ipAddress: null,
      metadata: { provider, branch, commit: String(commit).slice(0, 40), reason },
    }));
  } catch {
    console.warn('[webhook] could not record an ignored push in the audit log');
  }
}

export const NEVER_RAN_REASON = 'Push received, but no build or deploy ran for it';

/**
 * A deployment row that never ran: no rollout happened, so there is no image to restart or roll
 * back to. Covers rows marked skipped and the PENDING rows older webhook handlers left behind
 * (no environment, no metadata, never deployed).
 */
export function deploymentNeverRan(dep: Pick<Deployment, 'status' | 'environmentId' | 'metadata' | 'deployedAt'>): boolean {
  if (dep.deployedAt) return false;
  if (dep.metadata && (dep.metadata as Record<string, unknown>).neverRan === true) return true;
  return dep.status === DeploymentStatus.PENDING && !dep.environmentId && !dep.metadata;
}

/**
 * Deploy history without the rows that never ran (skipped pushes and pull requests that got no
 * preview), unless `includeSkipped`. Those rows are kept, so nothing is migrated: the portal shows
 * them behind "Show skipped pushes" and the audit log still has every ignored push.
 */
export function visibleDeployments<T extends Pick<Deployment, 'status' | 'environmentId' | 'metadata' | 'deployedAt'>>(rows: T[], includeSkipped = false): T[] {
  return includeSkipped ? rows : rows.filter((d) => !deploymentNeverRan(d));
}

/** Who started a deploy through the API, stored on the row (`metadata.trigger`) for the history. */
export type DeployTrigger = 'portal' | 'ci' | 'assistant';

/**
 * Only credentials decide the label: an agent token, an SDK token, or the agent behind an approved
 * typed action (`actingAgent`, lib/agent-act-as.ts: the route then runs as the approving person,
 * so the request itself carries no agent token). A person's session is always `portal`, whatever
 * the request body says. Webhook-started deploys are labelled where they are recorded
 * (lib/argocd-sync-history.ts).
 */
export function deployTrigger(
  req: { humanJwt?: boolean; sdkToken?: boolean; agentToken?: { kind?: string; name?: string } },
  actingAgent?: { kind?: string; name?: string } | null,
): { trigger: DeployTrigger; via?: string } {
  const agent = req.agentToken || actingAgent || null;
  if (agent?.kind === 'mcp_grant') return { trigger: 'assistant', via: agent.name };
  if (agent) return { trigger: 'ci', via: agent.name };
  if (req.sdkToken) return { trigger: 'ci', via: 'SDK token' };
  return { trigger: 'portal' };
}

/** Leftover webhook rows older than this are marked skipped by the recovery job. */
export const STALE_WEBHOOK_DEPLOYMENT_MS = 10 * 60 * 1000;

/** Marks PENDING rows left by older webhook handlers as skipped (terminated, never ran). */
export async function skipStaleWebhookDeployments(now: number = Date.now()): Promise<number> {
  const repo = (await getDb()).getRepository(Deployment);
  const rows = await repo.find({ where: { status: DeploymentStatus.PENDING }, take: 500 });
  let skipped = 0;
  for (const dep of rows || []) {
    if (!deploymentNeverRan(dep)) continue;
    if (dep.createdAt && new Date(dep.createdAt).getTime() > now - STALE_WEBHOOK_DEPLOYMENT_MS) continue;
    dep.status = DeploymentStatus.TERMINATED;
    dep.metadata = { neverRan: true, skipped: true, skippedReason: NEVER_RAN_REASON };
    await repo.save(dep);
    skipped++;
  }
  return skipped;
}
