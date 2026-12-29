/**
 * Deployments in `GET /projects`: what the dashboard and project list show.
 *
 * Rows that never ran (skipped pushes, old PENDING webhook rows) are left out,
 * the same as the deploy history's default. Each row carries who started it as
 * `deployedBy: { id, name }` (display name only, never an email).
 */
import type { Deployment } from '../entities/Deployment';
import { visibleDeployments } from './push-decision';

export interface Deployer { id: string; name: string }

type ListedDeployment<T> = T & { deployedBy: Deployer | null };

/** Deployer ids of the rows that will be listed (for one user lookup). */
export function deployerIds(projects: Array<{ deployments?: Deployment[] | null }>): string[] {
  const ids = new Set<string>();
  for (const p of projects) {
    for (const d of visibleDeployments(p.deployments || [])) if (d.deployedById) ids.add(d.deployedById);
  }
  return [...ids];
}

export function listedDeployments<T extends Pick<Deployment, 'status' | 'environmentId' | 'metadata' | 'deployedAt' | 'deployedById'>>(
  rows: T[] | null | undefined,
  namesById: Map<string, string>,
): Array<ListedDeployment<T>> {
  return visibleDeployments(rows || []).map((d) => {
    const name = d.deployedById ? namesById.get(d.deployedById) : undefined;
    return { ...d, deployedBy: d.deployedById && name ? { id: d.deployedById, name } : null };
  });
}
