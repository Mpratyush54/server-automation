import { requireProjectAccess, listAccessibleProjectIds } from '../lib/project-access';
import { ProjectAccessRole } from '../entities/ProjectMember';
import { In } from 'typeorm';
import { Router, Request, Response } from 'express';
import { getDb } from '../config/database';
import { DbConnection, DbConnectionStatus, DbType } from '../entities/DbConnection';
import { UserRole } from '../entities/User';
import { expressAuthenticate, AuthenticatedRequest } from '../middleware/auth';
import { requireRoleGate } from '../lib/role-gate';

const router = Router();

router.get('/db-connections', expressAuthenticate, async (req: Request, res: Response) => {
  try {
    const { projectId } = req.query as Record<string, string>;
    const ds = await getDb();
    const ids = await listAccessibleProjectIds((req as AuthenticatedRequest).user, (req as AuthenticatedRequest).agentToken);
    if (projectId) {
      const access = await requireProjectAccess(req as AuthenticatedRequest, String(projectId), ProjectAccessRole.VIEWER);
      if (access.ok === false) return res.status(access.status).json({ error: access.error });
    }
    const filter = projectId ? { projectId: String(projectId) } : ids === null ? {} : { projectId: In(ids) };
    const connections = await ds.getRepository(DbConnection).find({ where: filter });
    return res.json(connections);
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

router.post('/db-connections', expressAuthenticate, requireRoleGate('role.db-connections.manage'), async (req: Request, res: Response) => {
  try {
    const body = req.body;
    const ds = await getDb();
    const repo = ds.getRepository(DbConnection);

    const access = await requireProjectAccess(req as AuthenticatedRequest, String(body.projectId || ''), ProjectAccessRole.DEVOPS);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });
    const conn = repo.create({
      projectId: body.projectId,
      dbType: body.dbType as DbType,
      poolSize: body.poolSize || 10,
      status: DbConnectionStatus.CONNECTED,
      lastHeartbeat: new Date(),
    });
    const saved = await repo.save(conn);
    return res.status(201).json(saved);
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

router.post('/db-connections/:id/test', expressAuthenticate, async (req: Request, res: Response) => {
  try {
    const ds = await getDb();
    const repo = ds.getRepository(DbConnection);
    const conn = await repo.findOne({ where: { id: req.params.id } });
    if (!conn) return res.status(404).json({ error: 'DB Connection not found' });
    const access = await requireProjectAccess(req as AuthenticatedRequest, conn.projectId, ProjectAccessRole.DEVOPS);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });

    // The API cannot open the app's database itself: the SDK reports the connection in
    // every heartbeat. Return that report instead of marking it connected.
    return res.json({ status: conn.status, lastHeartbeat: conn.lastHeartbeat ?? null });
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

router.delete('/db-connections/:id', expressAuthenticate, requireRoleGate('role.db-connections.manage'), async (req: Request, res: Response) => {
  try {
    const ds = await getDb();
    const repo = ds.getRepository(DbConnection);
    const conn = await repo.findOne({ where: { id: req.params.id } });
    if (!conn) return res.status(404).json({ error: 'DB Connection not found' });
    const access = await requireProjectAccess(req as AuthenticatedRequest, conn.projectId, ProjectAccessRole.DEVOPS);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });

    await repo.remove(conn);
    return res.json({ success: true });
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

export default router;
