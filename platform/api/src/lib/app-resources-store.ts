import type { ContainerResources } from './app-resources';

/**
 * Stored container resources of a project's environment, read at deploy time so source and
 * preview workloads are generated with them. A read failure keeps the built-in values (the deploy
 * itself already needs the database, so this only logs).
 */
export async function storedEnvironmentResources(projectId: string, environmentName: string): Promise<ContainerResources | null> {
  try {
    const { getDb } = await import('../config/database');
    const { Environment } = await import('../entities/Environment');
    const ds = await getDb();
    const env = await ds.getRepository(Environment).findOne({ where: { projectId, name: environmentName as any } });
    return env?.resources ?? null;
  } catch (e: any) {
    console.warn(`[resources] could not read stored resources for ${environmentName}: ${e?.message || e}`);
    return null;
  }
}
