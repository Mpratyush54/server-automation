/**
 * Upgrade from the portal (#7). The upgrade itself is `platformctl upgrade --to vX.Y.Z --yes`, run
 * on the host by a host-operation Job (lib/host-ops.ts) with the same boundary as the
 * platform-auto-upgrade CronJob. So it takes the same pre-upgrade backup, preflight, health gates,
 * rollback and history as the command line; the target binary is downloaded and verified by the
 * installed platformctl exactly as over SSH. There is no second upgrade path here.
 *
 * Admin role, a human session, a recent second factor and a typed confirmation of the version
 * change ("v2.0.6 -> v2.0.7"); one host task at a time; every start is audited.
 *
 * Portal host operations are off by default (`platformctl host-operations enable` turns them on).
 * While they are off, the page and banner still show the new version and the server command, and
 * POST answers 403 host_operations_disabled.
 */
import { NextFunction, Request, Router, Response } from 'express';
import * as k8s from '@kubernetes/client-node';
import {
  AuthenticatedRequest, expressAuthenticate, logAudit, requireHumanJwt, requireRecentMfa,
} from '../middleware/auth';
import { requireRoleGate } from '../lib/role-gate';
import { loadKubeConfig } from '../lib/kube-config';
import { isNewer, promotedRelease, stableTag } from '../lib/release-check';
import {
  HOST_OPS_ENABLE_COMMAND, HostOpBusyError, HostOpDisabledError, HostOpInvalidError, activeHostOp, hostOperationsEnabled,
  hostOpsDisabledBody, listHostOps, readHostOp, startHostOp,
} from '../lib/host-ops';

const router = Router();

export interface UpgradeRecord { from: string; to: string; status: string; started: string | null; error: string }

/** platform/platform-upgrade-history (written by platformctl upgrade): newest first, no secrets. */
export function parseUpgradeHistory(raw: string | null | undefined, limit = 20): UpgradeRecord[] {
  if (!raw) return [];
  try {
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return list.slice(-limit).reverse().map((r: any) => ({
      from: String(r?.From || ''),
      to: String(r?.To || ''),
      status: String(r?.Status || ''),
      started: typeof r?.Started === 'string' ? r.Started : null,
      // Errors from the CLI can be long; the full text stays in the Job log and on the host.
      error: String(r?.Error || '').slice(0, 500),
    }));
  } catch {
    return [];
  }
}

export type HistoryReader = () => Promise<string | null>;
const clusterHistory: HistoryReader = async () => {
  const kc = new k8s.KubeConfig();
  loadKubeConfig(kc);
  try {
    const cm: any = await kc.makeApiClient(k8s.CoreV1Api).readNamespacedConfigMap({ namespace: 'platform', name: 'platform-upgrade-history' });
    return (cm?.body ?? cm)?.data?.['history.json'] ?? null;
  } catch {
    return null;
  }
};
let readHistory: HistoryReader = clusterHistory;
export function setUpgradeHistoryReaderForTests(r: HistoryReader | null): void { readHistory = r || clusterHistory; }

export function currentVersion(): string | null {
  return stableTag(process.env.PLATFORM_IMAGE_TAG);
}

/** The exact confirmation text for a change. */
export const confirmationText = (from: string, to: string) => `${from} -> ${to}`;

/** What to run on the server when the portal cannot do it. */
export function serverCommand(to: string | null): string {
  return to ? `sudo platformctl upgrade --to ${to}` : 'sudo platformctl upgrade';
}

const admin = [expressAuthenticate, requireRoleGate('role.platform.upgrade')];

router.get('/platform/upgrade', ...admin, async (_req, res: Response) => {
  const current = currentVersion();
  const latest = await promotedRelease();
  let active = null;
  let runs: any[] = [];
  let history: UpgradeRecord[] = [];
  let clusterOk = true;
  const enabled = await hostOperationsEnabled();
  try {
    [active, runs, history] = await Promise.all([activeHostOp(), listHostOps(['upgrade']), readHistory().then((h) => parseUpgradeHistory(h))]);
  } catch {
    clusterOk = false;
  }
  const available = !!current && !!latest && isNewer(current, latest.tag);
  res.setHeader('Cache-Control', 'no-store');
  return res.json({
    current: current || process.env.PLATFORM_IMAGE_TAG || null,
    latest,
    updateAvailable: available,
    // No release information: no outbound internet access, or GitHub unreachable.
    releaseInfo: latest ? 'available' : 'unavailable',
    // Off by default: then the page shows serverCommand instead of the Upgrade button.
    hostOperations: { enabled, enableCommand: HOST_OPS_ENABLE_COMMAND },
    canUpgrade: available && clusterOk && enabled,
    confirmation: available ? confirmationText(current!, latest!.tag) : null,
    active,
    runs: runs.slice(0, 10),
    history,
    serverCommand: serverCommand(latest?.tag || null),
  });
});

router.get('/platform/upgrade/operations/:name', ...admin, async (req, res) => {
  try {
    const op = await readHostOp(String(req.params.name));
    if (!op || op.kind !== 'upgrade') return res.status(404).json({ error: 'Not found' });
    res.setHeader('Cache-Control', 'no-store');
    return res.json(op);
  } catch {
    return res.status(503).json({ error: 'Upgrade status unavailable' });
  }
});

// Checked before step-up: nobody confirms a second factor for an upgrade that cannot start.
const requireHostOps = async (req: Request, res: Response, next: NextFunction) => {
  if (await hostOperationsEnabled()) return next();
  return res.status(403).json(hostOpsDisabledBody(serverCommand(stableTag(req.body?.to))));
};

router.post('/platform/upgrade', ...admin, requireHostOps, requireHumanJwt, requireRecentMfa(), async (req: AuthenticatedRequest, res: Response) => {
  const current = currentVersion();
  if (!current) {
    return res.status(409).json({ error: 'This server does not report a release version. Upgrade on the server.', serverCommand: serverCommand(null) });
  }
  const latest = await promotedRelease();
  if (!latest) {
    return res.status(409).json({ error: 'Release information is unavailable (no outbound internet access?). Upgrade on the server.', serverCommand: serverCommand(null) });
  }
  const to = stableTag(req.body?.to);
  // Only the promoted release, and only forward: the same rule platformctl applies.
  if (!to || to !== latest.tag) return res.status(400).json({ error: `Only the latest release (${latest.tag}) can be installed from the portal` });
  if (!isNewer(current, to)) return res.status(400).json({ error: `This server already runs ${current}` });
  const expected = confirmationText(current, to);
  if (String(req.body?.confirm || '').trim() !== expected) {
    return res.status(400).json({ error: `Type "${expected}" to confirm`, confirmation: expected });
  }
  try {
    const op = await startHostOp({
      kind: 'upgrade',
      args: ['upgrade', `--to=${to}`, '--yes'],
      requestedBy: req.user?.email || req.user?.id || 'unknown',
      summary: `Upgrade ${current} to ${to}`,
      deadlineSeconds: 3 * 3600,
    });
    await logAudit({ userId: req.user?.id, action: 'platform.upgrade.start', targetType: 'host-operation', targetId: op.name, metadata: { from: current, to }, ip: req.ip });
    return res.status(202).json({ operation: op, from: current, to });
  } catch (err: any) {
    if (err instanceof HostOpDisabledError) return res.status(403).json(hostOpsDisabledBody(serverCommand(to)));
    if (err instanceof HostOpBusyError) return res.status(409).json({ error: err.message, code: 'HOST_OPERATION_RUNNING', active: err.active });
    if (err instanceof HostOpInvalidError) return res.status(400).json({ error: err.message });
    return res.status(503).json({ error: 'The upgrade could not be started. Run it on the server.', serverCommand: serverCommand(to) });
  }
});

export default router;
