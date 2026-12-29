/**
 * Argo CD status across a project's environments. The overview shows the worst environment,
 * labelled with its name, so a broken production is not hidden behind a healthy staging.
 */
export type ArgoTone = 'ok' | 'warn' | 'down' | 'neutral';

export interface ArgoView { label: string; tone: ArgoTone }

/** Status shown when the API could not be reached for an environment. */
export const ARGO_OFFLINE = { connected: false, syncStatus: 'Offline', healthStatus: 'Unknown' };

/** Production first, then the first environment the project has. */
export function defaultArgoEnvironment(environments: { name: string }[] | null | undefined): string {
  const names = (environments || []).map((e) => String(e.name));
  return names.includes('production') ? 'production' : names[0] || '';
}

/** Plain tone and label for one environment's status. */
export function argoView(status: any): ArgoView | null {
  if (!status) return null;
  const health = String(status.healthStatus || 'Unknown');
  const sync = String(status.syncStatus || 'Unknown');
  if (status.connected === false) return { label: 'Not connected', tone: 'neutral' };
  if (health === 'Degraded' || health === 'Missing') return { label: `${health}, ${sync}`, tone: 'down' };
  if (health === 'Progressing' || sync === 'OutOfSync') return { label: `${health}, ${sync}`, tone: 'warn' };
  if (health === 'Healthy' && sync === 'Synced') return { label: 'Healthy, synced', tone: 'ok' };
  return { label: `${health}, ${sync}`, tone: 'neutral' };
}

const RANK: Record<ArgoTone, number> = { down: 3, warn: 2, neutral: 1, ok: 0 };

/**
 * The worst status of all environments, with `environment` set to its name. Ties keep the
 * earlier environment, and production is put first, so it wins a tie.
 */
export function worstArgoStatus(statuses: Record<string, any>): any {
  const names = Object.keys(statuses).sort((a, b) => (a === 'production' ? -1 : b === 'production' ? 1 : 0));
  let worst: { name: string; status: any; rank: number } | null = null;
  for (const name of names) {
    const view = argoView(statuses[name]);
    if (!view) continue;
    const rank = RANK[view.tone];
    if (!worst || rank > worst.rank) worst = { name, status: statuses[name], rank };
  }
  return worst ? { ...worst.status, environment: worst.name } : null;
}
