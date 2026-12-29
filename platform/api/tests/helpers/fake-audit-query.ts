/**
 * In-memory stand-in for the TypeORM query builder GET /audit-logs uses: it applies the same
 * filters (project scope, project, action, cursor), ordering and limit to plain rows, so route
 * tests do not need Postgres. Rows: { id, action, targetType, targetId, metadata, performedAt }.
 */
function micros(ts: unknown): string {
  // Postgres to_char(..., 'YYYY-MM-DD"T"HH24:MI:SS.US'): six fraction digits, no zone.
  const d = new Date((ts ?? 0) as any);
  const iso = (Number.isNaN(d.getTime()) ? new Date(0) : d).toISOString().replace('Z', '');
  const [base, frac = '0'] = iso.split('.');
  return `${base}.${frac.padEnd(6, '0')}`;
}

export function fakeAuditQuery(rows: any[]) {
  const params: Record<string, any> = {};
  let limit = Infinity;
  const qb: any = {
    addSelect: () => qb,
    andWhere: (_sql: string, p: Record<string, any> = {}) => { Object.assign(params, p); return qb; },
    where: (_sql: string, p: Record<string, any> = {}) => { Object.assign(params, p); return qb; },
    orderBy: () => qb,
    addOrderBy: () => qb,
    limit: (n: number) => { limit = n; return qb; },
    take: (n: number) => { limit = n; return qb; },
    async getRawAndEntities() {
      const inScope = (r: any, ids: string[]) =>
        ids.includes(String(r.metadata?.projectId ?? '')) || (r.targetType === 'Project' && ids.includes(String(r.targetId)));
      let out = rows.filter((r) => {
        if (params.scopeIds && !inScope(r, params.scopeIds)) return false;
        if (params.projectIds && !inScope(r, params.projectIds)) return false;
        if (params.action && !(r.action === params.action || String(r.action).startsWith(`${params.action}.`))) return false;
        if (params.cursorTs) {
          const t = micros(r.performedAt);
          if (!(t < params.cursorTs || (t === params.cursorTs && String(r.id) < params.cursorId))) return false;
        }
        return true;
      });
      out = out.sort((a, b) => {
        const ta = micros(a.performedAt);
        const tb = micros(b.performedAt);
        if (ta !== tb) return ta < tb ? 1 : -1;
        return String(a.id) < String(b.id) ? 1 : -1;
      }).slice(0, limit);
      return { entities: out.map((r) => ({ ...r })), raw: out.map((r) => ({ cursor_ts: micros(r.performedAt) })) };
    },
  };
  return qb;
}
