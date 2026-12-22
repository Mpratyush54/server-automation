import { validateCommand } from '../../../src/lib/command-guard';
import {
  COMMAND_HINTS,
  SCOPE_HINTS,
  hintForCommand,
  hintForMissingRole,
  hintForMissingScopes,
  kubectlView,
} from '../../../src/lib/denial-hints';
import { AGENT_ACTIONS } from '../../../src/lib/agent-actions';

describe('denial hint table', () => {
  it('has unique ids and at least one example per row', () => {
    const ids = COMMAND_HINTS.map((r) => r.hint.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const row of COMMAND_HINTS) expect(row.examples.length).toBeGreaterThan(0);
  });

  // Every example must resolve to its own row (first match wins), so rows cannot shadow each other.
  for (const row of COMMAND_HINTS) {
    for (const example of row.examples) {
      it(`${row.hint.id}: "${example}"`, () => {
        const hint = hintForCommand(validateCommand(example));
        expect(hint?.id).toBe(row.hint.id);
      });
    }
  }

  it('names tools that exist as typed actions or read tools', () => {
    const actionTools = new Set(Object.values(AGENT_ACTIONS).map((d) => d.tool));
    const readTools = new Set(['platform_list_pods', 'platform_get_pod_logs', 'platform_health']);
    for (const row of [...COMMAND_HINTS.map((r) => r.hint), ...SCOPE_HINTS.map((r) => r.hint)]) {
      if (row.tool) expect(actionTools.has(row.tool) || readTools.has(row.tool)).toBe(true);
    }
  });

  it('every action scope has a scope hint pointing at its tool', () => {
    for (const def of Object.values(AGENT_ACTIONS)) {
      const hint = hintForMissingScopes([def.scope]);
      expect(hint.scope).toBe(def.scope);
      if (def.type !== 'env.unset') expect(hint.tool).toBe(def.tool);
    }
  });
});

describe('the reported case: patching an Argo CD Application', () => {
  it('says to use the deploy tool, whether flags come first or not', () => {
    for (const cmd of ['kubectl -n argocd patch application shop --type merge -p {"spec":{}}', 'kubectl patch app shop -n argocd -p {}']) {
      const v = validateCommand(cmd);
      const hint = hintForCommand(v);
      expect(hint).toMatchObject({ id: 'argocd-application-edit', tool: 'platform_request_deploy', scope: 'actions:deploy' });
    }
  });
});

describe('no hint when there is nothing to add', () => {
  it.each(['kubectl get deploy -n platform', 'kubectl describe node n1', 'uptime'])('%s', (cmd) => {
    expect(hintForCommand(validateCommand(cmd))).toBeNull();
  });
});

describe('rm -rf / refusal', () => {
  it('explains why and what to do instead', () => {
    const v = validateCommand('rm -rf /');
    expect(v.riskLevel).toBe('denied');
    const hint = hintForCommand(v);
    expect(hint?.id).toBe('recursive-delete');
    expect(hint?.suggestion).toMatch(/Cairn/);
  });
});

describe('scope and role hints', () => {
  it('falls back to a generic scope hint', () => {
    expect(hintForMissingScopes(['replays:read'])).toMatchObject({ id: 'scope-missing', scope: 'replays:read' });
  });
  it('picks the first known scope', () => {
    expect(hintForMissingScopes(['bogus', 'actions:rollback']).id).toBe('scope-actions-rollback');
  });
  it('names the role', () => {
    expect(hintForMissingRole(['admin', 'devops'], 'Dee')).toMatchObject({ id: 'role-missing', role: 'admin' });
  });
});

describe('kubectlView', () => {
  it('skips global flags and finds the namespace', () => {
    expect(kubectlView(['kubectl', '-n', 'argocd', 'patch', 'app', 'x', '-p', '{}'])).toEqual({
      sub: 'patch', args: ['app', 'x'], namespace: 'argocd', flagsBeforeSubcommand: true,
    });
    expect(kubectlView(['kubectl', 'get', 'pods', '--namespace=web'])).toMatchObject({ sub: 'get', namespace: 'web', flagsBeforeSubcommand: false });
    expect(kubectlView(['helm', 'list'])).toBeNull();
  });
});
