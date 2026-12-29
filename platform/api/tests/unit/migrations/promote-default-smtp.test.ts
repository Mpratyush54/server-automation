/**
 * Migration 1799000000810: an upgraded install whose only (or newest) smtp_configs row was saved
 * with is_default = false gets that row promoted, and an existing default is never changed.
 */
import { PromoteDefaultSmtp1799000000810 } from '../../../src/migrations/1799000000810-PromoteDefaultSmtp';

type Row = { id: string; is_default: boolean; updated_at: number };

/** Applies the migration's single UPDATE to an in-memory table, following its SQL. */
function runner(rows: Row[]) {
  const queries: string[] = [];
  const q = {
    query: jest.fn(async (sql: string) => {
      queries.push(sql);
      if (/UPDATE "smtp_configs" SET "is_default" = true/.test(sql)
        && /ORDER BY "updated_at" DESC/.test(sql)
        && /NOT EXISTS \(SELECT 1 FROM "smtp_configs" WHERE "is_default" = true\)/.test(sql)) {
        if (rows.some((r) => r.is_default) || rows.length === 0) return [];
        const newest = [...rows].sort((a, b) => b.updated_at - a.updated_at)[0];
        newest.is_default = true;
      }
      return [];
    }),
  } as any;
  return { q, queries };
}

it('promotes the most recently updated row when none is the default', async () => {
  const rows: Row[] = [
    { id: 'old', is_default: false, updated_at: 1 },
    { id: 'new', is_default: false, updated_at: 5 },
  ];
  const { q, queries } = runner(rows);
  await new PromoteDefaultSmtp1799000000810().up(q);
  expect(queries).toHaveLength(1);
  expect(rows.find((r) => r.id === 'new')!.is_default).toBe(true);
  expect(rows.find((r) => r.id === 'old')!.is_default).toBe(false);
});

it('leaves an existing default alone', async () => {
  const rows: Row[] = [
    { id: 'chosen', is_default: true, updated_at: 1 },
    { id: 'newer', is_default: false, updated_at: 9 },
  ];
  const { q } = runner(rows);
  await new PromoteDefaultSmtp1799000000810().up(q);
  expect(rows.map((r) => r.is_default)).toEqual([true, false]);
});

it('does nothing on an empty table, and down is a no-op', async () => {
  const { q } = runner([]);
  await new PromoteDefaultSmtp1799000000810().up(q);
  await expect(new PromoteDefaultSmtp1799000000810().down()).resolves.toBeUndefined();
});
