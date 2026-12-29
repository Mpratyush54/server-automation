import { splitArgv, type CommandValidationResult } from './command-guard';

/**
 * Useful refusals for AI agents: when the command guard refuses (or holds) a command, or a
 * token lacks a scope, say why and what to do instead — usually a dedicated MCP tool that goes
 * through the typed action approval flow (routes/agent-actions.ts).
 *
 * All mappings live in the two tables below. Every row carries example inputs; the unit test
 * (tests/unit/lib/denial-hints.test.ts) checks each example resolves to its own row, so the
 * table and its tests cannot drift apart.
 */
export interface DenialHint {
  /** Stable id of the table row. */
  id: string;
  /** Why the request was refused or held, in one sentence. */
  reason: string;
  /** What to do instead. */
  suggestion: string;
  /** MCP tool to use instead, when one exists. */
  tool?: string;
  /** Scope the agent token or connection needs. */
  scope?: string;
  /** Role the person behind the agent needs. */
  role?: string;
}

/** kubectl argv with global flags removed: subcommand, positional args and namespace. */
export interface KubectlView {
  sub: string;
  /** Positional arguments after the subcommand (resource types and names). */
  args: string[];
  namespace: string | null;
  /** Subcommand was not argv[1] (global flags came first). */
  flagsBeforeSubcommand: boolean;
}

/** Flags that take a separate value (`-n argocd`). */
const VALUE_FLAGS = new Set(['-n', '--namespace', '-o', '--output', '-l', '--selector', '-f', '--filename', '-p', '--patch', '--type', '--context', '-c', '--container', '--field-selector', '--replicas', '--image']);

export function kubectlView(argv: string[]): KubectlView | null {
  if (argv[0] !== 'kubectl') return null;
  const positional: string[] = [];
  let namespace: string | null = null;
  let firstPositionalIndex = -1;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-n' || a === '--namespace') { namespace = argv[i + 1] ?? null; i++; continue; }
    if (a.startsWith('--namespace=')) { namespace = a.slice('--namespace='.length); continue; }
    if (a.startsWith('-n') && a.length > 2 && !a.startsWith('--')) { namespace = a.slice(2); continue; }
    if (a.startsWith('-')) { if (VALUE_FLAGS.has(a)) i++; continue; }
    if (firstPositionalIndex < 0) firstPositionalIndex = i;
    positional.push(a);
  }
  if (positional.length === 0) return null;
  return { sub: positional[0], args: positional.slice(1), namespace, flagsBeforeSubcommand: firstPositionalIndex !== 1 };
}

const ARGO_APP_RE = /^(applications?|apps?)(\.argoproj\.io)?(\/|$)/i;
const SECRETISH_RE = /^(secrets?|configmaps?|cm)(\/|\.|$)/i;
const SCALING_RE = /^(hpa|horizontalpodautoscalers?|scaledobjects?)(\.|\/|$)/i;

function targetsArgoApplication(k: KubectlView): boolean {
  return k.args.some((a) => a.split(',').some((r) => ARGO_APP_RE.test(r)))
    || (k.namespace === 'argocd' && k.args.some((a) => /^app/i.test(a)));
}

interface CommandHintRow {
  hint: DenialHint;
  examples: string[];
  match: (ctx: { argv: string[]; k: KubectlView | null; validation: CommandValidationResult }) => boolean;
}

const MUTATING_SUBS = new Set(['patch', 'edit', 'apply', 'replace', 'delete', 'create', 'annotate', 'label', 'set']);

/** First matching row wins, so specific rows come before generic ones. */
export const COMMAND_HINTS: CommandHintRow[] = [
  {
    hint: {
      id: 'argocd-application-edit',
      reason: 'Cairn owns its Argo CD Applications; editing one directly is undone at the next deploy and skips the audit trail.',
      suggestion: 'Use platform_request_deploy to roll out a ref or image, or platform_request_deploy_folder to change which folder an environment deploys from.',
      tool: 'platform_request_deploy',
      scope: 'actions:deploy',
    },
    examples: [
      'kubectl patch application my-app -n argocd --type merge -p {}',
      'kubectl -n argocd patch app my-app --type merge -p {}',
      'kubectl edit applications.argoproj.io/my-app -n argocd',
      'kubectl delete app my-app -n argocd',
    ],
    match: ({ k }) => !!k && MUTATING_SUBS.has(k.sub) && targetsArgoApplication(k),
  },
  {
    hint: {
      id: 'set-image',
      reason: 'Changing a workload image by hand bypasses the deploy pipeline and is reverted by Argo CD.',
      suggestion: 'Use platform_request_deploy with imageTag (or ref) instead.',
      tool: 'platform_request_deploy',
      scope: 'actions:deploy',
    },
    examples: ['kubectl set image deploy/web web=ghcr.io/acme/web:2 -n my-app'],
    match: ({ k }) => !!k && k.sub === 'set' && k.args[0] === 'image',
  },
  {
    hint: {
      id: 'env-and-secrets',
      reason: 'Environment variables and secrets are stored by Cairn and written into the namespace at deploy time; manual edits are overwritten and values would pass through the transcript.',
      suggestion: 'Use platform_request_env_set or platform_request_env_unset. Values are write-only and never echoed.',
      tool: 'platform_request_env_set',
      scope: 'actions:env',
    },
    examples: [
      'kubectl set env deploy/web FOO=bar -n my-app',
      'kubectl create secret generic db --from-literal=password=x -n my-app',
      'kubectl patch secret db -n my-app -p {}',
      'kubectl edit configmap app-config -n my-app',
    ],
    match: ({ k }) => !!k && ((k.sub === 'set' && k.args[0] === 'env')
      || (MUTATING_SUBS.has(k.sub) && k.args.some((a) => SECRETISH_RE.test(a)))),
  },
  {
    hint: {
      id: 'scaling',
      reason: 'Replica counts are managed by the environment autoscaling settings; a manual scale is reverted.',
      suggestion: 'Use platform_request_autoscaling to change min/max replicas and targets.',
      tool: 'platform_request_autoscaling',
      scope: 'actions:autoscaling',
    },
    examples: ['kubectl scale deploy/web --replicas=3 -n my-app', 'kubectl autoscale deploy web --max=5 -n my-app', 'kubectl patch hpa web -n my-app -p {}'],
    match: ({ k }) => !!k && (k.sub === 'scale' || k.sub === 'autoscale'
      || (MUTATING_SUBS.has(k.sub) && k.args.some((a) => SCALING_RE.test(a)))),
  },
  {
    hint: {
      id: 'rollback',
      reason: 'Rolling back outside Cairn leaves its deployment history and Argo CD out of step.',
      suggestion: 'Use platform_request_rollback with the current deployment id (platform_list_deployments).',
      tool: 'platform_request_rollback',
      scope: 'actions:rollback',
    },
    examples: ['kubectl rollout undo deploy/web -n my-app', 'helm rollback my-release 3'],
    match: ({ argv, k }) => (!!k && k.sub === 'rollout' && k.args[0] === 'undo') || (argv[0] === 'helm' && argv[1] === 'rollback'),
  },
  {
    hint: {
      id: 'shell-chaining',
      reason: 'Only one command per call is allowed; pipes, ;, && and substitutions are refused.',
      suggestion: 'Send each command separately, or use a dedicated read tool such as platform_list_pods or platform_get_pod_logs.',
    },
    examples: ['kubectl get pods -n my-app | grep web', 'kubectl get pods && kubectl get svc'],
    match: ({ validation }) => validation.matchedPolicy === 'deny-shell-chaining',
  },
  {
    hint: {
      id: 'recursive-delete',
      reason: 'Forced and recursive deletes (rm -f, rm -rf) are always refused: run against the server they could wipe it.',
      suggestion: 'To remove an app, delete its environment or project in Cairn. To free disk space, ask an administrator to check the server; platform_health shows its state.',
      tool: 'platform_health',
    },
    examples: ['rm -rf /', 'rm -rf /*'],
    match: ({ validation }) => validation.matchedPolicy === 'deny-rm-rf-root' || validation.matchedPolicy === 'deny-recursive-wipe',
  },
  {
    hint: {
      id: 'client-override-flags',
      reason: 'Flags that switch cluster, user or credentials are refused.',
      suggestion: 'Drop --kubeconfig, --server, --token, --as and similar flags; commands always run against this cluster as the API.',
    },
    examples: ['kubectl get pods --kubeconfig /tmp/k', 'kubectl get pods --as admin'],
    match: ({ validation }) => validation.matchedPolicy === 'deny-client-override-flags',
  },
  {
    hint: {
      id: 'flags-before-subcommand',
      reason: 'The subcommand must come right after the program name.',
      suggestion: 'Reorder it, for example "kubectl get pods -n my-app" instead of "kubectl -n my-app get pods".',
    },
    examples: ['kubectl -n my-app get pods'],
    match: ({ k, validation }) => !!k && k.flagsBeforeSubcommand && validation.matchedPolicy === 'no-matching-policy',
  },
  {
    hint: {
      id: 'read-pods-and-logs',
      reason: 'There is a dedicated read tool for this.',
      suggestion: 'Use platform_list_pods or platform_get_pod_logs; they need no confirm step.',
      tool: 'platform_list_pods',
      scope: 'cluster:read',
    },
    examples: ['kubectl logs web-7d9f -n my-app', 'kubectl get pods -n my-app'],
    match: ({ k }) => !!k && (k.sub === 'logs' || (k.sub === 'get' && k.args.some((a) => /^(pods?|po)(\/|$)/i.test(a)))),
  },
  {
    hint: {
      id: 'remote-fetch',
      reason: 'curl and wget are not on the allowlist, and only a few hosts would be reachable anyway.',
      suggestion: 'Use platform_health or the read tools to inspect the platform instead of fetching URLs.',
      tool: 'platform_health',
    },
    examples: ['curl https://example.com', 'wget http://example.org/file'],
    match: ({ argv }) => argv[0] === 'curl' || argv[0] === 'wget',
  },
  {
    hint: {
      id: 'not-allowlisted',
      reason: 'The command is not on the allowlist.',
      suggestion: 'Read the platform://command-policy resource for the allowed forms, or use a dedicated MCP tool.',
    },
    examples: ['nano /etc/hosts'],
    match: ({ validation }) => validation.matchedPolicy === 'no-matching-policy',
  },
];

/** Hint for a refused or held command; null when there is nothing useful to add. */
export function hintForCommand(validation: CommandValidationResult): DenialHint | null {
  const argv = splitArgv(validation.normalizedCommand || '');
  const ctx = { argv, k: kubectlView(argv), validation };
  // Allowed commands only match the rows that name a better tool; the generic rows need a refusal.
  const row = COMMAND_HINTS.find((r) => r.match(ctx));
  return row ? row.hint : null;
}

interface ScopeHintRow {
  scope: string;
  hint: DenialHint;
}

const ADD_SCOPE = 'Ask the owner of this agent token to create a token with this scope on the AI agents (MCP) page, or reconnect the assistant and tick it.';

export const SCOPE_HINTS: ScopeHintRow[] = [
  { scope: 'actions:deploy', hint: { id: 'scope-actions-deploy', reason: 'This token may not request deploys.', suggestion: ADD_SCOPE, scope: 'actions:deploy', tool: 'platform_request_deploy' } },
  { scope: 'actions:rollback', hint: { id: 'scope-actions-rollback', reason: 'This token may not request rollbacks.', suggestion: ADD_SCOPE, scope: 'actions:rollback', tool: 'platform_request_rollback' } },
  { scope: 'actions:env', hint: { id: 'scope-actions-env', reason: 'This token may not request environment variable changes.', suggestion: ADD_SCOPE, scope: 'actions:env', tool: 'platform_request_env_set' } },
  { scope: 'actions:deploy-folder', hint: { id: 'scope-actions-deploy-folder', reason: 'This token may not request deploy folder changes.', suggestion: ADD_SCOPE, scope: 'actions:deploy-folder', tool: 'platform_request_deploy_folder' } },
  { scope: 'actions:autoscaling', hint: { id: 'scope-actions-autoscaling', reason: 'This token may not request autoscaling changes.', suggestion: ADD_SCOPE, scope: 'actions:autoscaling', tool: 'platform_request_autoscaling' } },
  { scope: 'commands:validate', hint: { id: 'scope-commands-validate', reason: 'This token may not check commands.', suggestion: ADD_SCOPE, scope: 'commands:validate' } },
  { scope: 'commands:execute', hint: { id: 'scope-commands-execute', reason: 'This token may not run commands.', suggestion: `${ADD_SCOPE} Prefer a dedicated tool where one exists.`, scope: 'commands:execute' } },
  { scope: 'projects:read', hint: { id: 'scope-projects-read', reason: 'This token may not read projects.', suggestion: ADD_SCOPE, scope: 'projects:read' } },
];

/** Hint for the first missing scope that has a row; a generic hint otherwise. */
export function hintForMissingScopes(missing: string[]): DenialHint {
  for (const scope of missing) {
    const row = SCOPE_HINTS.find((r) => r.scope === scope);
    if (row) return row.hint;
  }
  return { id: 'scope-missing', reason: `This token lacks ${missing.join(', ')}.`, suggestion: ADD_SCOPE, scope: missing[0] };
}

/** Hint when the person behind the agent lacks the role an action needs. */
export function hintForMissingRole(roles: string[], who: string): DenialHint {
  return {
    id: 'role-missing',
    reason: `${who} does not have a role that may do this.`,
    suggestion: `This needs one of these roles: ${roles.join(', ')}. Ask an administrator, or ask someone with that role to run it.`,
    role: roles[0],
  };
}
