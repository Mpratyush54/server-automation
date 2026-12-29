/**
 * Route access table.
 *
 * Walks every route mounted under /api, finds each access gate middleware (role lists, named role
 * gates, RBAC permissions) and probes it with a person of each built-in role and with an agent
 * token. The result is compared with the committed table in role-table.json, so any change to who
 * may call a route shows up as a diff in review.
 *
 * Regenerate after an intended change:
 *   UPDATE_ROLE_TABLE=1 npx jest tests/unit/role-parity.test.ts
 */
jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: jest.fn().mockImplementation(() => ({
    loadFromCluster: jest.fn(),
    loadFromDefault: jest.fn(),
    makeApiClient: jest.fn().mockReturnValue({}),
  })),
  CoreV1Api: jest.fn(),
  AppsV1Api: jest.fn(),
  NetworkingV1Api: jest.fn(),
  CustomObjectsApi: jest.fn(),
  V1Deployment: jest.fn(),
  V1Service: jest.fn(),
}));

import fs from 'fs';
import path from 'path';
import apiRouter from '../../src/routes/api';
import { gateInfoOf } from '../../src/middleware/auth';
import { PERMISSIONS, ROLE_GATES, ROLE_PRESETS, RoleGate, rolesForGate } from '../../src/config/permissions';
import { formatPortalAccess, PORTAL_ACCESS_FILE } from './role-table-format';

const TABLE_FILE = path.join(__dirname, 'role-table.json');
const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..');
const ROLES = ['admin', 'devops', 'tech_lead', 'developer', 'viewer'] as const;

export interface GateRow {
  kind: string;
  /** Named role gate or RBAC permission(s) the route uses; null for an unnamed role list. */
  name: string | null;
  /** Built-in roles (no custom role) the gate lets through. */
  roles: string[];
  /** Whether an agent token with every scope passes this gate. */
  agent: boolean;
}

export interface RouteRow {
  method: string;
  path: string;
  middleware: string[];
  gates: GateRow[];
}

type Outcome = boolean | 'error';

function probe(fn: Function, extra: Record<string, unknown>): Promise<Outcome> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: Outcome) => {
      if (!done) {
        done = true;
        resolve(v);
      }
    };
    const res: any = {
      statusCode: 200,
      status(code: number) { this.statusCode = code; return this; },
      json() { finish(false); return this; },
      send() { finish(false); return this; },
      end() { finish(false); return this; },
      set() { return this; },
      setHeader() { return this; },
    };
    const req: any = {
      headers: {}, method: 'GET', path: '/', url: '/', originalUrl: '/', params: {}, query: {}, body: {},
      get: () => undefined, header: () => undefined, ...extra,
    };
    try {
      const out = fn(req, res, (err?: unknown) => finish(err ? 'error' : true));
      if (out && typeof out.then === 'function') out.catch(() => finish('error'));
    } catch {
      finish('error');
    }
    setTimeout(() => finish('error'), 2000);
  });
}

async function describeGate(fn: Function): Promise<GateRow> {
  const info = gateInfoOf(fn)!;
  const roles: string[] = [];
  for (const role of ROLES) {
    const out = await probe(fn, { user: { id: `probe-${role}`, role, roleId: null, email: `${role}@probe`, name: role } });
    if (out === 'error') throw new Error(`gate ${info.kind} ${info.name || ''} errored for role ${role}`);
    if (out) roles.push(role);
  }
  const agentOut = await probe(fn, {
    agentToken: {
      id: 'probe-agent', name: 'probe', scopes: ['*'], grantedScopes: ['*'], tokenPrefix: 'plat_agent_probe',
      kind: 'agent_token', owner: null,
    },
  });
  if (agentOut === 'error') throw new Error(`gate ${info.kind} ${info.name || ''} errored for an agent token`);
  return { kind: info.kind, name: info.name ?? null, roles, agent: agentOut };
}

function label(fn: Function): string {
  const info = gateInfoOf(fn);
  if (info) return `gate:${info.kind}`;
  return fn.name || '<anonymous>';
}

interface UseLayer { layer: any; fn: Function }

/** Every route under the API router with the middleware that runs before its handler. */
export async function buildRouteTable(): Promise<RouteRow[]> {
  const rows: RouteRow[] = [];
  // Middleware added with router.use() in a router mounted at '/' runs for every later route whose
  // path it matches, in that router and in routers mounted after it.
  const uses: UseLayer[] = [];

  const walk = async (stack: any[]) => {
    for (const layer of stack) {
      if (layer.route) {
        const route = layer.route;
        const paths: string[] = Array.isArray(route.path) ? route.path : [route.path];
        const methods = Object.keys(route.methods).filter((m) => route.methods[m]).map((m) => (m === '_all' ? 'ALL' : m.toUpperCase()));
        const routeFns: Function[] = route.stack.slice(0, -1).map((l: any) => l.handle);
        for (const p of paths) {
          const before = uses.filter((u) => u.layer.match(String(p))).map((u) => u.fn);
          const fns = [...before, ...routeFns];
          const gates: GateRow[] = [];
          for (const fn of fns) if (gateInfoOf(fn)) gates.push(await describeGate(fn));
          for (const method of methods) {
            rows.push({ method, path: String(p), middleware: fns.map(label), gates });
          }
        }
      } else if (layer.handle && Array.isArray(layer.handle.stack)) {
        if (!layer.regexp?.fast_slash) throw new Error(`router mounted below '/' is not supported by this walker: ${layer.regexp}`);
        await walk(layer.handle.stack);
      } else if (typeof layer.handle === 'function' && layer.handle.length < 4) {
        uses.push({ layer, fn: layer.handle });
      }
    }
  };
  await walk((apiRouter as any).stack);

  // Stable order: path, then method; duplicates keep mount order (the first one wins in Express).
  return rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => (a.r.path < b.r.path ? -1 : a.r.path > b.r.path ? 1 : a.r.method < b.r.method ? -1 : a.r.method > b.r.method ? 1 : a.i - b.i))
    .map(({ r }) => r);
}

function readTable(): RouteRow[] | null {
  try {
    return JSON.parse(fs.readFileSync(TABLE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

describe('route access table (role-table.json)', () => {
  let table: RouteRow[];

  beforeAll(async () => {
    table = await buildRouteTable();
  }, 60_000);

  it('matches the committed table', () => {
    const json = JSON.stringify(table, null, 2) + '\n';
    if (process.env.UPDATE_ROLE_TABLE === '1') {
      fs.writeFileSync(TABLE_FILE, json);
      return;
    }
    const committed = readTable();
    if (JSON.stringify(committed) !== JSON.stringify(table)) {
      // One line, so the table can be copied from a CI log when node_modules is not installed locally.
      process.stdout.write(`ROLE_TABLE_JSON ${JSON.stringify(table)}\n`);
    }
    expect(committed).toEqual(table);
  });

  it('covers the API', () => {
    expect(table.length).toBeGreaterThan(200);
    expect(table.filter((r) => r.gates.length > 0).length).toBeGreaterThan(50);
  });

  it('names every role gate (no literal role lists on routes)', () => {
    const unnamed = table
      .filter((r) => r.gates.some((g) => !g.name))
      .map((r) => `${r.method} ${r.path}`);
    expect(unnamed).toEqual([]);
  });

  it('admits exactly the roles config/permissions.ts declares for each gate', () => {
    const wrong: string[] = [];
    for (const r of table) {
      for (const g of r.gates) {
        if (g.kind === 'permission') {
          const perms = (g.name || '').split(',');
          const expected = ROLES.filter((role) => perms.every((p) => (ROLE_PRESETS[role] || []).includes(p as any)));
          if (expected.join() !== g.roles.join()) wrong.push(`${r.method} ${r.path} ${g.name}: ${g.roles} != ${expected}`);
        } else {
          const expected = ROLES.filter((role) => rolesForGate(g.name as RoleGate).includes(role));
          if (expected.join() !== g.roles.join()) wrong.push(`${r.method} ${r.path} ${g.name}: ${g.roles} != ${expected}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it('uses every named role gate on at least one route', () => {
    const used = new Set(table.flatMap((r) => r.gates.map((g) => g.name)));
    expect(Object.keys(ROLE_GATES).filter((g) => !used.has(g))).toEqual([]);
  });

  it('keeps role gate names apart from RBAC permission names', () => {
    for (const gate of Object.keys(ROLE_GATES)) {
      expect(gate.startsWith('role.')).toBe(true);
      expect(Object.prototype.hasOwnProperty.call(PERMISSIONS, gate)).toBe(false);
    }
  });

  it("matches the portal's copy of the access rules (api-access.generated.ts)", () => {
    const file = path.join(REPO_ROOT, PORTAL_ACCESS_FILE);
    const expected = formatPortalAccess(table, ROLE_GATES, Object.keys(PERMISSIONS), ROLE_PRESETS);
    if (process.env.UPDATE_ROLE_TABLE === '1') {
      fs.writeFileSync(file, expected);
      return;
    }
    const actual = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : '';
    expect(actual).toBe(expected);
  });
});
