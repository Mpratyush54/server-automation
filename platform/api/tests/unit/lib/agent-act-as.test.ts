import { consumeActAs, registerActAs, revokeActAs } from '../../../src/lib/agent-act-as';
import { isActionRoute, isToolRoute } from '../../../src/lib/mcp-loopback';
import { describeAgentActor, runWithAuditAgent, currentAuditAgent, withAgentAttribution } from '../../../src/lib/audit-context';
import { AGENT_ACTIONS, parseDeployFolder, sanitizeActionResult, ActionInputError } from '../../../src/lib/agent-actions';

const audit = { agent: { kind: 'agent_token' as const, id: 't1', name: 'laptop' }, onBehalfOf: { id: 'u1', name: 'Dee' } };

describe('act-as grants', () => {
  it('are single use', () => {
    const nonce = registerActAs({ userId: 'u1', audit });
    expect(consumeActAs(nonce)?.userId).toBe('u1');
    expect(consumeActAs(nonce)).toBeNull();
  });
  it('can be revoked and reject junk', () => {
    const nonce = registerActAs({ userId: 'u1', audit });
    revokeActAs(nonce);
    expect(consumeActAs(nonce)).toBeNull();
    expect(consumeActAs('x'.repeat(64))).toBeNull();
    expect(consumeActAs(undefined)).toBeNull();
  });
  it('expire', () => {
    const now = Date.now();
    const spy = jest.spyOn(Date, 'now').mockReturnValue(now);
    const nonce = registerActAs({ userId: 'u1', audit });
    spy.mockReturnValue(now + 31_000);
    expect(consumeActAs(nonce)).toBeNull();
    spy.mockRestore();
  });
});

describe('loopback routes', () => {
  it('action routes are separate from MCP tool routes', () => {
    expect(isActionRoute('POST', '/api/deploy')).toBe(true);
    expect(isToolRoute('POST', '/api/deploy')).toBe(false);
    expect(isActionRoute('PUT', '/api/projects/p/environment/KEY')).toBe(true);
    expect(isActionRoute('POST', '/api/agent/actions/x/approve')).toBe(false);
    expect(isToolRoute('POST', '/api/agent/actions/x/approve')).toBe(false);
    expect(isToolRoute('POST', '/api/agent/actions')).toBe(true);
  });
  it('every typed action replays an allowed route', () => {
    const params: Record<string, Record<string, unknown>> = {
      deploy: { projectId: 'p', environmentId: 'e' },
      rollback: { projectId: 'p', deploymentId: 'd' },
      'env.set': { projectId: 'p', key: 'K', secret: true },
      'env.unset': { projectId: 'p', key: 'K', type: 'plain' },
      'deploy_folder.set': { projectId: 'p', environmentId: 'e', deployFolder: 'k8s' },
      'autoscaling.set': { projectId: 'p', environmentId: 'e', settings: { enabled: false, minReplicas: 1, maxReplicas: 2 } },
    };
    for (const def of Object.values(AGENT_ACTIONS)) {
      const r = def.request(params[def.type], 'v', 'why');
      expect(isActionRoute(r.method, `/api${r.path}`)).toBe(true);
    }
  });
});

describe('audit context', () => {
  it('describes the actor', () => {
    expect(describeAgentActor(audit)).toBe('agent "laptop" on behalf of Dee');
    expect(describeAgentActor({ ...audit, onBehalfOf: null })).toBe('agent "laptop" on behalf of no owner');
  });
  it('merges attribution without overriding explicit keys', () => {
    expect(withAgentAttribution({ projectId: 'p', agent: 'kept' }, audit)).toMatchObject({ projectId: 'p', agent: 'kept', onBehalfOf: { id: 'u1' } });
    expect(withAgentAttribution(undefined, audit)).toMatchObject({ actor: 'agent "laptop" on behalf of Dee' });
    expect(withAgentAttribution({ a: 1 }, undefined)).toEqual({ a: 1 });
  });
  it('is scoped to the async call', async () => {
    expect(currentAuditAgent()).toBeUndefined();
    await runWithAuditAgent(audit, async () => {
      await Promise.resolve();
      expect(currentAuditAgent()?.agent.name).toBe('laptop');
    });
    expect(currentAuditAgent()).toBeUndefined();
  });
});

describe('action helpers', () => {
  it('validates deploy folders', () => {
    expect(parseDeployFolder('apps/web/', true)).toBe('apps/web');
    for (const bad of ['/etc', '../x', 'a/../b', 'a b', 'a//b']) expect(() => parseDeployFolder(bad, true)).toThrow(ActionInputError);
    expect(parseDeployFolder(undefined, false)).toBeUndefined();
  });
  it('strips value-like fields from results', () => {
    expect(sanitizeActionResult({ key: 'K', value: 'secret', nested: { token: 't', ok: true } })).toEqual({ key: 'K', nested: { ok: true } });
  });
});
