/**
 * Project config and secret rows are scoped to an environment by its id (portal writes, and
 * database credentials since this release) or by its name (database credentials saved by
 * earlier releases). Readers that serve one environment must accept both.
 */
import type { DataSource } from 'typeorm';
import { Environment } from '../entities/Environment';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface EnvironmentScope {
  /** Keys a row may carry for this environment, least specific first: [name, id]. Empty = no environment requested. */
  keys: string[];
  /** The Environment id when the reference resolved to one, otherwise the reference itself. */
  environmentId?: string;
}

/** Resolve an environment reference (name or id) of a project to the keys its rows may use. */
export async function resolveEnvironmentScope(ds: DataSource, projectId: string, ref: string | undefined): Promise<EnvironmentScope> {
  if (!ref) return { keys: [] };
  let env: Environment | null = null;
  try {
    env = await ds.getRepository(Environment).findOne({
      where: UUID_RE.test(ref) ? { id: ref, projectId } : { name: ref as any, projectId },
    });
  } catch {
    env = null;
  }
  if (!env?.id) return { keys: [ref], environmentId: ref };
  const keys = Array.from(new Set([env.name, env.id].filter((k): k is string => !!k)));
  return { keys, environmentId: env.id };
}

/**
 * Rows that apply to the scope, ordered so that applying them in turn lets the most specific
 * value win: global rows, then name-keyed rows, then id-keyed rows. Rows of other environments
 * are dropped. With no environment requested every row applies, in its original order.
 */
export function rowsInScope<T extends { environmentId?: string | null }>(rows: T[], scope: EnvironmentScope): T[] {
  if (!scope.keys.length) return rows.slice();
  return rows
    // 0 = global, 1 = name-keyed, 2 = id-keyed; another environment's rows also get 0 and are dropped below.
    .map((row, index) => ({ row, index, rank: row.environmentId ? scope.keys.indexOf(row.environmentId) + 1 : 0 }))
    .filter((r) => !r.row.environmentId || r.rank > 0)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((r) => r.row);
}
