import { Router, Request, Response } from 'express';
import { contract } from '../lib/contract';
import type { ClusterCapacityDto } from '../contracts';
import { UserRole } from '../entities/User';
import { AuthenticatedRequest, expressAuthenticate } from '../middleware/auth';
import { capacityDetail, capacitySummary, readClusterCapacity } from '../lib/cluster-capacity';

/**
 * GET /cluster/capacity: CPU and memory the nodes can hand out against what pods reserved
 * (requests) and may use at most (limits), and pods waiting for room. Administrators and DevOps
 * see every node and the waiting pods by name; everyone else a summary (shares and counts).
 */
const router = Router();

export function seesCapacityDetail(req: AuthenticatedRequest): boolean {
  if (req.agentToken || req.sdkToken) return false;
  return req.user?.role === UserRole.ADMIN || req.user?.role === UserRole.DEVOPS;
}

router.get('/cluster/capacity', expressAuthenticate, async (req: Request, res: Response) => {
  try {
    const capacity = await readClusterCapacity();
    const detail = seesCapacityDetail(req as AuthenticatedRequest);
    return res.json(contract<ClusterCapacityDto>(detail ? { detail: true, ...capacityDetail(capacity) } : { detail: false, ...capacitySummary(capacity) }));
  } catch (err: any) {
    console.warn(`[capacity] ${err?.message || err}`);
    return res.status(503).json({ error: 'Cluster capacity is unavailable. Try again when the cluster is reachable.' });
  }
});

export default router;
