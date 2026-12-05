/**
 * The deploy folder of an environment: the path in the Git repository that its Argo CD
 * Application reads manifests from (`spec.source.path`), for example `k8s-preview` for
 * development and `k8s` for production in a monorepo.
 *
 * It is stored per environment (`environments.deploy_folder`) and used on every create,
 * update and sync of that environment's Application. A deploy without a folder keeps the
 * stored one, and when none is stored it keeps the path the Application already has, so a
 * deploy or sync never resets the folder to the default.
 */

export const DEFAULT_DEPLOY_FOLDER = 'k8s';
export const DEPLOY_FOLDER_MAX_LENGTH = 255;

export class DeployFolderError extends Error {
  readonly statusCode = 400;
}

/**
 * Normalizes and validates a deploy folder. Returns null for an empty value (unset).
 * Accepted: a relative path inside the repository (`k8s`, `deploy/preview`, `.` for the root).
 * Refused: absolute paths (`/k8s`, `C:\k8s`), `..` segments, backslashes, control characters
 * and characters outside letters, digits and `. _ - / @ +`.
 */
export function normalizeDeployFolder(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new DeployFolderError('The deploy folder must be a string');
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > DEPLOY_FOLDER_MAX_LENGTH) {
    throw new DeployFolderError(`The deploy folder must be at most ${DEPLOY_FOLDER_MAX_LENGTH} characters`);
  }
  if (trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('~')) {
    throw new DeployFolderError('The deploy folder must be a path relative to the repository root, for example k8s or deploy/preview');
  }
  if (trimmed.includes('\\')) throw new DeployFolderError('Use forward slashes in the deploy folder');
  if (!/^[A-Za-z0-9._@+\-/]+$/.test(trimmed)) {
    throw new DeployFolderError('The deploy folder may only contain letters, digits and . _ - / @ +');
  }
  const segments = trimmed.split('/').filter((s) => s !== '' && s !== '.');
  if (segments.some((s) => s === '..')) throw new DeployFolderError('The deploy folder must stay inside the repository (no ..)');
  return segments.length ? segments.join('/') : '.';
}

/** Like normalizeDeployFolder, but returns the message instead of throwing (for validation calls). */
export function deployFolderProblem(value: unknown): string | null {
  try {
    normalizeDeployFolder(value);
    return null;
  } catch (err: any) {
    return err?.message || 'Invalid deploy folder';
  }
}

/** Folder used when nothing else names one: the bundled example for this repository, else k8s. */
export function defaultDeployFolder(repositoryUrl: string | null | undefined, example = 'examples/sdk-demo/k8s'): string {
  return (repositoryUrl || '').toLowerCase().includes('server-automation') ? example : DEFAULT_DEPLOY_FOLDER;
}

/**
 * The folder a deploy of an environment uses, in order of precedence:
 *  1. the folder the deploy request named (already saved on the environment by POST /deploy);
 *  2. the environment's stored deploy folder;
 *  3. the folder recorded on the deployment (rollbacks and deployments from older versions);
 *  4. null: keep the path the existing Argo CD Application has (see ensureAndSyncArgoApp),
 *     or the default for a new Application.
 * Invalid stored values are skipped rather than sent to Argo CD.
 */
export function resolveDeployFolder(opts: {
  requested?: unknown;
  environmentFolder?: unknown;
  deploymentFolder?: unknown;
}): string | null {
  for (const candidate of [opts.requested, opts.environmentFolder, opts.deploymentFolder]) {
    try {
      const folder = normalizeDeployFolder(candidate);
      if (folder) return folder;
    } catch { /* skip invalid values */ }
  }
  return null;
}

/** Path for an Argo CD Application: the resolved folder, else the existing path, else the default. */
export function argoSourcePath(resolved: string | null, existingPath: unknown, fallback: string = DEFAULT_DEPLOY_FOLDER): string {
  if (resolved) return resolved;
  if (typeof existingPath === 'string' && existingPath.trim()) return existingPath;
  return fallback;
}
