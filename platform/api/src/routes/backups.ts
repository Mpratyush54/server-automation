import { Router } from 'express';
import { contract } from '../lib/contract';
import type { BackupOverview, ProjectBackupCoverage } from '../contracts';
import * as k8s from '@kubernetes/client-node';
import { AuthenticatedRequest, expressAuthenticate, expressRequireRole } from '../middleware/auth';
import { UserRole } from '../entities/User';
import { ProjectAccessRole } from '../entities/ProjectMember';
import { requireProjectAccess } from '../lib/project-access';
import {
  parseBackupStatus, parseBackupHistory, parseBackupSettings, backupMetrics, parseBackupStorage, postgresRecovery,
  backupOverview, projectBackupCoverage, ArchiverRow, BackupHistoryEntry, BackupItem,
} from '../lib/backup-status';
import { loadKubeConfig } from '../lib/kube-config';
import { AppDataSource } from '../config/database';

const router = Router();

function kubeConfig() {
  const kc = new k8s.KubeConfig();
  loadKubeConfig(kc);
  return kc;
}

const notFound = (err: any) => err?.code === 404 || err?.response?.statusCode === 404 || err?.statusCode === 404;

/** Latest result of each operation, plus the backup run history (history.json; empty on older ConfigMaps). */
async function statuses(kc = kubeConfig()): Promise<{ items: BackupItem[]; history: BackupHistoryEntry[] }> {
  const client = kc.makeApiClient(k8s.CoreV1Api);
  let history: BackupHistoryEntry[] = [];
  const items = await Promise.all(['backup', 'restore-test'].map(async operation => {
    try {
      const cm = await client.readNamespacedConfigMap({ namespace: 'platform', name: `platform-backup-${operation}` });
      if (operation === 'backup') history = parseBackupHistory(cm.data?.['history.json']);
      return { operation, status: parseBackupStatus(cm.data?.['status.json'] || '') };
    } catch (err: any) {
      if (notFound(err)) return { operation, status: null };
      throw err;
    }
  }));
  return { items, history };
}

/** Nightly time and retention published by `backup init` / `backup schedule` (no secrets). */
async function settingsSummary(kc: k8s.KubeConfig) {
  try {
    const cm = await kc.makeApiClient(k8s.CoreV1Api).readNamespacedConfigMap({ namespace: 'platform', name: 'platform-backup-settings' });
    return parseBackupSettings(cm.data?.['settings.json']);
  } catch {
    return null;
  }
}

/** Non-secret target summary written by platformctl (#186). */
async function storageSummary(kc: k8s.KubeConfig) {
  try {
    const cm = await kc.makeApiClient(k8s.CoreV1Api).readNamespacedConfigMap({ namespace: 'platform', name: 'platform-backup-target' });
    return parseBackupStorage(cm.data);
  } catch {
    return parseBackupStorage(null);
  }
}

async function customObject(kc: k8s.KubeConfig, group: string, version: string, plural: string, name: string): Promise<any | null> {
  try {
    return await kc.makeApiClient(k8s.CustomObjectsApi).getNamespacedCustomObject({ group, version, namespace: 'databases', plural, name });
  } catch {
    return null;
  }
}

async function archiver(): Promise<ArchiverRow | null> {
  try {
    const rows = await AppDataSource.query('SELECT last_archived_time, last_failed_time FROM pg_stat_archiver');
    return rows?.[0] ?? null;
  } catch {
    return null;
  }
}

async function postgres(kc: k8s.KubeConfig) {
  const cluster = await customObject(kc, 'postgresql.cnpg.io', 'v1', 'clusters', 'postgresql');
  if (!cluster) return postgresRecovery(null, null, null);
  const [store, row] = await Promise.all([customObject(kc, 'barmancloud.cnpg.io', 'v1', 'objectstores', 'postgresql-backup'), archiver()]);
  return postgresRecovery(cluster, store, row);
}

/** Everything both backup views read, in one round of cluster calls. */
async function backupState() {
  const kc = kubeConfig();
  const [{ items, history }, storage, pg, settings] = await Promise.all([statuses(kc), storageSummary(kc), postgres(kc), settingsSummary(kc)]);
  return { items, history, storage, pg, settings };
}

router.get('/settings/backups', expressAuthenticate, expressRequireRole([UserRole.DEVOPS]), async (_req, res) => {
  try {
    const { items, history, storage, pg, settings } = await backupState();
    return res.json(contract<BackupOverview>(backupOverview(items, storage, pg, settings, history)));
  } catch { return res.status(503).json({ error: 'Backup status unavailable' }); }
});

/**
 * Whether a project's databases are covered by Cairn's nightly backup and PostgreSQL
 * point-in-time recovery. Project viewers may read it; it carries no bucket, endpoint,
 * credentials, sizes or archive ids.
 */
router.get('/projects/:projectId/backups/coverage', expressAuthenticate, async (req, res) => {
  try {
    const access = await requireProjectAccess(req as AuthenticatedRequest, req.params.projectId, ProjectAccessRole.VIEWER);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });
    const { items, storage, pg, settings } = await backupState();
    const backup = items.find(i => i.operation === 'backup')?.status ?? null;
    return res.json(contract<ProjectBackupCoverage>(projectBackupCoverage(backup, settings, storage, pg)));
  } catch { return res.status(503).json({ error: 'Backup status unavailable' }); }
});

router.get('/settings/backups/metrics', expressAuthenticate, expressRequireRole([UserRole.DEVOPS]), async (_req, res) => {
  try {
    const { items } = await statuses();
    return res.type('text/plain; version=0.0.4').send(items.map(i => i.status ? backupMetrics(i.operation, i.status) : '').join(''));
  } catch { return res.status(503).send('Backup status unavailable'); }
});
export default router;
