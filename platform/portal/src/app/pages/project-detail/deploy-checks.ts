/**
 * Deploy form checks and deploy history views (pure, unit tested in deploy-checks.spec.ts).
 * The API repeats every check: POST /deploy validates the folder and refuses hosts other
 * environments own, so these only show the problem before submit.
 */

/** Same rule as the API's lib/deploy-folder.ts: a relative path inside the repository. */
export function deployFolderError(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const v = String(value).trim();
  if (!v) return null;
  if (v.length > 255) return 'Use at most 255 characters.';
  if (v.startsWith('/') || /^[A-Za-z]:/.test(v) || v.startsWith('~')) return 'Use a path relative to the repository root, for example k8s or deploy/preview.';
  if (v.includes('\\')) return 'Use forward slashes.';
  if (!/^[A-Za-z0-9._@+\-/]+$/.test(v)) return 'Use only letters, digits and . _ - / @ +';
  if (v.split('/').some((s) => s === '..')) return 'The folder must stay inside the repository (no ..).';
  return null;
}

/** Messages from POST /projects/:id/deploy/validate. */
export function deployCheckErrors(result: any): string[] {
  if (!result) return [];
  const errors: string[] = [];
  if (result.folderError) errors.push(`Deploy folder: ${result.folderError}`);
  for (const c of result.conflicts || []) if (c?.message) errors.push(c.message);
  return errors;
}

/** Why a deployment failed: the summary line and the separate reasons, without repeats. */
export function deploymentFailure(dep: any): { summary: string; reasons: string[] } | null {
  if (dep?.status !== 'failed') return null;
  const m = dep.metadata || {};
  const reasons: string[] = Array.isArray(m.failureReasons) ? m.failureReasons.filter((r: unknown) => typeof r === 'string' && r) : [];
  if (reasons.length) return { summary: m.failureSummary || 'Deployment failed', reasons };
  return m.error ? { summary: String(m.error), reasons: [] } : null;
}

/**
 * Where a history row came from, else null (a deploy started in the portal): CI (an image change
 * Argo CD rolled out from the repository, or a deploy through an agent or SDK token), an AI
 * assistant, or Argo CD's own syncs.
 */
export function deploymentSourceLabel(dep: any): string | null {
  const m = dep?.metadata || {};
  if (m.trigger === 'ci') return m.triggeredVia ? `Deployed by CI (${m.triggeredVia})` : 'Deployed by CI';
  if (m.trigger === 'assistant') return m.triggeredVia ? `Deployed by assistant (${m.triggeredVia})` : 'Deployed by assistant';
  if (m.source !== 'argocd-sync') return null;
  return m.automated === true ? 'Argo CD auto-sync' : 'Argo CD sync';
}

/** Deploy history rows to show: rows that never ran only with "Show skipped pushes" on. */
export function historyRows(deployments: any[], showSkipped: boolean, neverRan: (d: any) => boolean): any[] {
  return showSkipped ? deployments || [] : (deployments || []).filter((d) => !neverRan(d));
}
