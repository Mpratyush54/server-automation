import { projectIdMongoFilter, resolveProjectRef } from '../lib/project-resolve';
import { requireProjectAccess, listAccessibleProjectIds } from '../lib/project-access';
import { Router, Request, Response } from 'express';
import { contract } from '../lib/contract';
import type { AuditLogDto, LogSearchDto } from '../contracts';
import { getDb } from '../config/database';
import { connectMongo } from '../config/mongoose';
import { AuditLog } from '../entities/AuditLog';
import { UserRole } from '../entities/User';
import { expressAuthenticate, expressRequireRole, requireAgentScopeOrRole, AuthenticatedRequest } from '../middleware/auth';
import { LogModel } from '../schemas/Log';

const router = Router();

const escapeRegex = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Case-insensitive match on the stored level: SDKs send upper case (`ERROR`), the
 * portal filters on lower case (`error`). `warn` also matches `WARNING` (Python).
 */
export function logLevelFilter(level: string): { $regex: string; $options: string } {
  const lower = level.trim().toLowerCase();
  const names = lower === 'warn' || lower === 'warning' ? ['warn', 'warning'] : [lower];
  return { $regex: `^(${names.map(escapeRegex).join('|')})$`, $options: 'i' };
}

const AUDIT_PAGE_DEFAULT = 100;
const AUDIT_PAGE_MAX = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** performed_at at full (microsecond) precision: a JS Date would drop rows on the page edge. */
const CURSOR_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?$/;

/** `before` cursor: `<performed_at>_<id>` of the last row of the previous page. */
export function parseAuditCursor(raw: string): { ts: string; id: string } | null {
  const i = raw.lastIndexOf('_');
  if (i < 0) return null;
  const ts = raw.slice(0, i);
  const id = raw.slice(i + 1);
  return CURSOR_TS.test(ts) && UUID.test(id) ? { ts, id } : null;
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * Newest first. Non-admins only see rows of projects they can access, filtered in SQL so a
 * page is never emptied by rows they cannot see. Paging: `limit` (1-200, default 100) and
 * `before` (the X-Next-Cursor header of the previous page). Optional `projectId` and `action`
 * (exact, or a prefix such as `deploy` for `deploy.*`). The body stays an array.
 */
router.get('/audit-logs', expressAuthenticate, requireAgentScopeOrRole(['audit:read'], [UserRole.DEVOPS, UserRole.TECH_LEAD]), async (req: Request, res: Response) => {
  try {
    const q = (k: string) => (req.query[k] == null ? '' : String(req.query[k]).trim());
    const limit = Math.min(AUDIT_PAGE_MAX, Math.max(1, parseInt(q('limit') || String(AUDIT_PAGE_DEFAULT), 10) || AUDIT_PAGE_DEFAULT));
    const before = q('before');
    const cursor = before ? parseAuditCursor(before) : null;
    if (before && !cursor) return res.status(400).json({ error: 'invalid_cursor', message: 'The page cursor is not valid. Reload the audit log.' });
    const projectId = q('projectId');
    if (projectId && !UUID.test(projectId)) return res.status(400).json({ error: 'projectId must be a project UUID' });
    const action = q('action').slice(0, 100);

    const auth = req as AuthenticatedRequest;
    const ids = await listAccessibleProjectIds(auth.user, auth.agentToken);
    if (projectId && ids !== null && !ids.includes(projectId)) return res.status(404).json({ error: 'Project not found' });
    if (ids !== null && ids.length === 0) return res.json([]);

    const ds = await getDb();
    const qb = ds.getRepository(AuditLog).createQueryBuilder('a')
      .addSelect(`to_char(a.performed_at, 'YYYY-MM-DD"T"HH24:MI:SS.US')`, 'cursor_ts');
    // Project scope: metadata.projectId, or the project itself as the target.
    const scope = (param: string) => `((a.metadata ->> 'projectId') IN (:...${param}) OR (a.target_type = 'Project' AND CAST(a.target_id AS text) IN (:...${param})))`;
    if (ids !== null) qb.andWhere(scope('scopeIds'), { scopeIds: ids });
    if (projectId) qb.andWhere(scope('projectIds'), { projectIds: [projectId] });
    if (action) qb.andWhere(`(a.action = :action OR a.action LIKE :actionPrefix ESCAPE '\\')`, { action, actionPrefix: `${escapeLike(action)}.%` });
    if (cursor) qb.andWhere('(a.performed_at, a.id) < (CAST(:cursorTs AS timestamp), CAST(:cursorId AS uuid))', { cursorTs: cursor.ts, cursorId: cursor.id });
    qb.orderBy('a.performed_at', 'DESC').addOrderBy('a.id', 'DESC').limit(limit + 1);

    const { entities, raw } = await qb.getRawAndEntities();
    const page = entities.slice(0, limit);
    if (entities.length > limit) {
      const last = raw[limit - 1];
      res.setHeader('X-Next-Cursor', `${last.cursor_ts}_${page[limit - 1].id}`);
    }
    return res.json(contract<AuditLogDto[]>(page));
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

router.get('/logs/search', expressAuthenticate, async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    if (authReq.agentToken) {
      const scopes = authReq.agentToken.scopes || [];
      if (!scopes.includes('*') && !scopes.includes('logs:read')) {
        return res.status(403).json({ error: 'Forbidden: Agent token missing logs:read scope' });
      }
    }
    const [projectId, environmentId, serviceName, level, search, limit, offset] =
      ['projectId', 'environmentId', 'serviceName', 'level', 'search', 'limit', 'offset'].map(key => req.query[key] == null ? '' : String(req.query[key]));
    await connectMongo();
    const ds = await getDb();
    const auth = req as AuthenticatedRequest;
    const ids = await listAccessibleProjectIds(auth.user, auth.agentToken);
    const filter: Record<string, any> = {};
    if (projectId) {
      const ref = await resolveProjectRef(ds, String(projectId));
      if (!ref) return res.status(404).json({ error: 'Project not found' });
      const access = await requireProjectAccess(auth, ref.id);
      if (access.ok === false) return res.status(access.status).json({ error: access.error });
      Object.assign(filter, await projectIdMongoFilter(ds, ref.id));
    } else if (ids !== null) {
      filter.$or = ids.length ? await Promise.all(ids.map(id => projectIdMongoFilter(ds, id))) : [{ projectId: { $in: [] } }];
    }

    if (environmentId) filter.environment = environmentId;
    if (serviceName) filter.serviceName = serviceName;
    if (level) filter.level = logLevelFilter(level);
    if (search) filter.message = { $regex: escapeRegex(search), $options: 'i' };

    const maxLimit = Math.min(500, Math.max(1, parseInt(limit || '50', 10) || 50));
    const skipOffset = Math.max(0, parseInt(offset || '0', 10) || 0);

    const [logs, total] = await Promise.all([
      LogModel.find(filter).sort({ timestamp: -1 }).skip(skipOffset).limit(maxLimit).lean(),
      LogModel.countDocuments(filter),
    ]);

    return res.json(contract<LogSearchDto>({ logs, total }));
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

export default router;
