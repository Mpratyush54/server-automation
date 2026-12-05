/**
 * Why an Argo CD sync failed, read from the Application itself, so deploy history shows Argo
 * CD's own reason instead of "ArgoCD sync timed out" (and nobody has to SSH in to find it):
 *  - `status.operationState.message` (the sync operation's message),
 *  - `status.operationState.syncResult.resources[]` that failed (per-resource messages, for
 *    example an admission webhook refusing an Ingress),
 *  - error conditions (`ComparisonError`, `InvalidSpecError`, `SyncError`, shared resources),
 *  - the health message of the app and of degraded resources.
 * Pod-level reasons come from lib/workload-diagnosis.ts; combineReasons merges both kinds
 * without repeating the same text.
 */

const FAILED_PHASES = new Set(['Failed', 'Error']);
const TERMINAL_PHASES = new Set(['Succeeded', 'Failed', 'Error']);
const REASON_MAX = 500;

export function clipReason(text: unknown, max = REASON_MAX): string {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

export function isFailedPhase(phase: unknown): boolean {
  return FAILED_PHASES.has(String(phase));
}

export function isTerminalPhase(phase: unknown): boolean {
  return TERMINAL_PHASES.has(String(phase));
}

function resourceName(r: any): string {
  const ns = r?.namespace ? `${r.namespace}/` : '';
  return `${r?.kind || 'Resource'} ${ns}${r?.name || ''}`.trim();
}

/** Messages Argo CD writes on success; they are not failure reasons. */
function isSuccessMessage(message: string): boolean {
  return /^successfully synced/i.test(message) || /^(created|configured|unchanged|pruned)$/i.test(message);
}

/** Reasons from the sync operation only (message and failed resources). */
export function argoOperationReasons(app: any): string[] {
  const op = app?.status?.operationState;
  if (!op) return [];
  const reasons: string[] = [];
  const message = clipReason(op.message);
  if (message && op.phase !== 'Succeeded' && !isSuccessMessage(message)) reasons.push(`Argo CD: ${message}`);
  for (const r of op.syncResult?.resources || []) {
    const failed = r?.status === 'SyncFailed' || isFailedPhase(r?.hookPhase);
    const text = clipReason(r?.message);
    if (failed && text) reasons.push(`${resourceName(r)}: ${text}`);
    else if (failed) reasons.push(`${resourceName(r)} could not be synced`);
  }
  return reasons;
}

/** Every Argo CD reason for an unhealthy or failed Application, most specific first. */
export function argoFailureReasons(app: any): string[] {
  const status = app?.status || {};
  const reasons = argoOperationReasons(app);
  for (const c of status.conditions || []) {
    const type = String(c?.type || '');
    if ((/Error$/.test(type) || type === 'SharedResourceWarning') && c?.message) reasons.push(`${type}: ${clipReason(c.message)}`);
  }
  const resourceMessages = new Set<string>();
  for (const r of status.resources || []) {
    const health = r?.health;
    if (health?.status === 'Degraded' && health.message) {
      resourceMessages.add(clipReason(health.message));
      reasons.push(`${resourceName(r)} is degraded: ${clipReason(health.message)}`);
    } else if (health?.status === 'Degraded') reasons.push(`${resourceName(r)} is degraded`);
  }
  // The app's health message usually repeats the degraded resource's; keep the one naming the resource.
  const health = status.health;
  if (health?.message && ['Degraded', 'Missing'].includes(health.status) && !resourceMessages.has(clipReason(health.message))) {
    reasons.push(`Health ${health.status}: ${clipReason(health.message)}`);
  }
  return combineReasons(reasons);
}

function key(text: string): string {
  return text.toLowerCase().replace(/^argo cd: /, '').replace(/[\s.]+/g, ' ').trim();
}

/**
 * Merge reason lists in order, dropping empty and repeated text. A reason whose text is
 * contained in another one is dropped (the longer, more specific one is kept).
 */
export function combineReasons(...lists: (string | null | undefined | (string | null | undefined)[])[]): string[] {
  const out: string[] = [];
  for (const raw of lists.flat()) {
    const reason = clipReason(raw);
    if (!reason) continue;
    const k = key(reason);
    if (!k) continue;
    if (out.some((o) => key(o).includes(k))) continue;
    for (let i = out.length - 1; i >= 0; i--) if (k.includes(key(out[i]))) out.splice(i, 1);
    out.push(reason);
  }
  return out;
}

/** Short status of an Application for deploy metadata. */
export function argoStatusSummary(app: any) {
  const status = app?.status || {};
  const op = status.operationState || {};
  return {
    sync: status.sync?.status || null,
    health: status.health?.status || null,
    phase: op.phase || null,
    message: op.message ? clipReason(op.message) : null,
    revision: op.syncResult?.revision || status.sync?.revision || null,
    startedAt: op.startedAt || null,
    finishedAt: op.finishedAt || null,
  };
}

/** "prefix: reason; reason" (or just the prefix). */
export function formatFailure(prefix: string, reasons: string[]): string {
  return reasons.length ? `${prefix}: ${reasons.join('; ')}` : prefix;
}
