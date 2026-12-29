# What an AI assistant can do

This page lists every tool the Cairn MCP server gives an AI assistant, and which cluster commands it may run. You manage the assistant's token and approve its requests in the portal: open **AI agents (MCP)** in the main menu.

Rules the assistant itself must follow: [Rules for AI agents](for-agents.md).

An assistant connected through the connector URL (`https://<your-domain>/mcp`) gets every tool below except `platform_login`, `platform_logout`, the approval tools and `platform_deploy`, which need a person and are only on the local MCP server. It sees only the projects of the person who approved it.

## Ask the assistant to look around

These tools only read. They are the safest choice and the assistant should prefer them.

| Tool | What it does | Permission it needs |
|---|---|---|
| `platform_health` | Checks that the server answers. | none |
| `platform_whoami` | Shows which token or person the assistant is signed in as. | any |
| `platform_bootstrap_status` | Shows install and component status. | any |
| `platform_list_projects` | Lists projects. | Read every project |
| `platform_get_project` | Shows one project (`id`). | Read every project |
| `platform_search_logs` | Searches app logs. Filters: `projectId`, `environmentId`, `serviceName`, `level`, `search`, `limit` (default 50), `offset`. | Read logs |
| `platform_list_pods` | Lists pods, optionally in one `namespace`. | Read nodes and pods, or Read install status |
| `platform_list_nodes` | Lists cluster nodes. | Read nodes and pods, or Read install status |
| `platform_get_pod_logs` | Shows one pod's logs (`namespace`, `podName`). | Read nodes and pods, Read install status, or Read logs |
| `platform_audit_logs` | Shows recent audit log entries. | Read the audit log |

Example: "List the pods in the `platform` namespace and show the last logs of the API pod."

### App status of one environment

On the local MCP server, four more read-only tools look at one project environment. Each takes `projectId` and `environmentId` (from `platform_get_project`). They work for any project the token or person can see, without cluster-wide rights.

| Tool | What it does | Permission it needs |
|---|---|---|
| `platform_app_pods` | Pods with phase, restarts, and each container's state, reason and exit code. | Read every project |
| `platform_app_events` | Kubernetes events, newest first. Optional `object` (pod or deployment name) and `type` (`Warning`). | Read every project |
| `platform_app_logs` | One container's logs (`pod`, optional `container`, `previous`, `tailLines`). `previous: true` reads the container that crashed. | Read every project and Read logs |
| `platform_app_env_status` | Variable names, and each referenced Secret and ConfigMap: exists or not, missing keys. Also `overrides`: Cairn variables that another source sets and that win over `cairn-env`, so the app gets that value from `process.env` instead of Cairn's. And `cairnEnv`: key names, skipped names, and workloads that need a restart. Never values. | Read every project |

Example: "Why is staging restarting? Check the pods, then read the previous container's logs." More: [Container resources and app status](../guides/app-resources-and-status.md).

## Ask for a change

These tools do not change anything by themselves. Each one opens a request that waits for a person to approve it in the portal (**AI agents (MCP)**, **Waiting for approval**). After approval, Cairn makes the change as the person the assistant acts for, so that person's role and project access apply. The audit log shows "agent *name* on behalf of *person*".

| Tool | What it asks for | Permission it needs |
|---|---|---|
| `platform_request_deploy` | Deploy a branch or tag (`ref`), `commitSha` or `imageTag` to an environment (`environmentId` or `environmentName`). Optional `deployFolder`. | Ask to deploy (`actions:deploy`) |
| `platform_request_rollback` | Roll back the current deployment (`deploymentId`) to the previous good one. | Ask to roll back (`actions:rollback`) |
| `platform_request_env_set` | Set a variable or secret (`key`, `value`, `secret`, optional `environmentId`). The value is never shown again, not even to the assistant. | Ask to change variables (`actions:env`) |
| `platform_request_env_unset` | Remove a variable or secret (`key`, `type`, optional `environmentId`). | Ask to change variables (`actions:env`) |
| `platform_request_deploy_folder` | Change the repository folder an environment deploys from. | Ask to change the deploy folder (`actions:deploy-folder`) |
| `platform_request_autoscaling` | Change autoscaling (`settings`: `enabled`, `minReplicas`, `maxReplicas`, targets). | Ask to change autoscaling (`actions:autoscaling`) |
| `platform_action_status` | Shows one request (`id`) or the assistant's recent requests. | any |
| `platform_list_deployments` | Lists a project's deployments, to find the `deploymentId` for a rollback. | Read every project |

Every request needs a `reason`, which the approver sees. Rules:

- A request expires after one hour if nobody decides.
- An assistant can never approve. Only a person signed in to the portal can.
- Rollbacks, removing a variable, and any change to an environment named `production` need someone other than the person the assistant acts for. Admins can turn this off for single-person installs with `AGENT_APPROVAL_ALLOW_OWNER=1` on the API.
- Who can approve: Admin, DevOps or Tech lead with access to the project. Rollbacks and the deploy folder need the DevOps project role; autoscaling needs Admin or DevOps.
- The person the assistant acts for needs a role that may make the change. If not, the request is refused straight away with a hint.

Example: "Deploy main to staging." The assistant calls `platform_request_deploy`, tells you it is waiting, you approve it in the portal, and the assistant checks `platform_action_status`.

## Run a cluster command

`platform_run_command` takes one `command`, plus optional `reason`, `confirm` and `approvalId`. It always works in two steps:

1. The assistant sends the command alone. Cairn checks it and answers with the risk level and what is needed. Nothing runs.
2. The assistant sends it again with `confirm: true` (and a `reason` when asked). Now it runs.

Example:

```
platform_run_command({ command: "kubectl get deploy -n platform" })
platform_run_command({ command: "kubectl get deploy -n platform", confirm: true })
```

## Which commands are allowed

Only one command per call. The command name comes first and the subcommand second, with no flags in between (`kubectl get pods -n platform` works, `kubectl -n platform get pods` does not).

### Runs after confirm

- `kubectl get`, `describe`, `top`, `api-resources`, `api-versions`, `version`, `cluster-info`
- `kubectl logs`, `kubectl explain`, `kubectl rollout status`
- `helm status`, `list`, `ls`, `history`, `show`
- `platformctl status`, `version`, `info`, `health`
- `uname`, `hostname`, `uptime`, `df`, `free`, `ps`, `whoami`, `id`, `date`, `pwd`, with only a few simple flags (for example `df -h`, `free -m`, `ps aux`)

### Runs after confirm and a reason

- `kubectl rollout restart`, `undo`, `pause`, `resume`
- `kubectl annotate`, `kubectl label`

### Needs a person's approval, then confirm and a reason

- Changes: `kubectl apply`, `create`, `patch`, `edit`, `scale`; `helm upgrade`, `install`, `rollback`
- Deletes: `kubectl delete`; `kubectl drain`, `cordon`, `uncordon`; `helm uninstall`, `helm delete`; `platformctl destroy`, `teardown`, `reset`
- Reading secrets: `kubectl get secret ... -o yaml` (or any output other than `wide` or `name`), `kubectl get --raw`, `kubectl cluster-info dump`, `helm get`

Anything not listed is refused (`no-matching-policy`).

### Always refused

- Chaining or substitution: `&&`, `;`, `|`, backticks, `$(`
- `rm -rf /` and wiping home or root folders
- `dd` from `/dev/`, `mkfs`
- Turning off authentication or RBAC, or deleting cluster roles and role bindings
- Sending secrets, passwords or tokens out with `curl` or `wget`
- `curl` or `wget` to any host other than `localhost`, `127.0.0.1`, `ghcr.io` or `github.com`
- `kubectl` or `helm` flags that switch cluster or identity, such as `--kubeconfig`, `--server`, `--token`, `--as`, `--insecure-skip-tls-verify`, `--post-renderer`
- `DROP DATABASE`, `DROP SCHEMA`
- Fork bombs and empty commands

## When something is refused

Refusals include a `hint` with the reason and what to do instead: `{ id, reason, suggestion, tool, scope, role }`. Common cases:

| You tried | The hint says |
|---|---|
| `kubectl patch` or `edit` of an Argo CD Application | Use `platform_request_deploy` or `platform_request_deploy_folder`. |
| `kubectl set image` | Use `platform_request_deploy` with `imageTag`. |
| `kubectl set env`, editing a Secret or ConfigMap | Use `platform_request_env_set` or `platform_request_env_unset`. |
| `kubectl scale`, `autoscale`, editing an HPA | Use `platform_request_autoscaling`. |
| `kubectl rollout undo`, `helm rollback` | Use `platform_request_rollback`. |
| `kubectl -n x get pods` | Put the subcommand first. |
| A pipe, `;` or `&&` | Send one command at a time. |
| A tool whose permission the token lacks | Which scope is missing, and to ask the token's owner for a new token. |
| A change the person behind the token may not make | Which role is needed. |

The full table lives in [`platform/api/src/lib/denial-hints.ts`](https://github.com/Mpratyush54/SERVER-automation/blob/master/platform/api/src/lib/denial-hints.ts).

## Approve a request

Requests from the [Ask for a change](#ask-for-a-change) tools are approved in the portal only; once approved, Cairn makes the change right away.

When a command needs a person, the first step returns an `approvalId`. A person with the Admin or DevOps role approves it. A delete or other destructive command must be approved by someone other than the person the token belongs to:

- **In the portal:** **Monitoring**, **AI agents**, **Waiting for approval**, then **Approve** or **Reject**.
- **In the AI tool:** `platform_login` (with `code` for accounts with two-factor sign-in), then:

| Tool | What it does |
|---|---|
| `platform_list_pending_commands` | Lists requests waiting for a person. |
| `platform_approve_command` | Approves one request (`id`). |
| `platform_reject_command` | Rejects one request (`id`, optional `reason`). |

Then the assistant runs the command with `confirm: true`, a `reason` and the `approvalId`. An approval lasts one hour, is used once, and works only for the token that asked.

## Sign in as a person

| Tool | What it does |
|---|---|
| `platform_login` | Signs in with `email` and `password`. Accounts with two-factor sign-in also give `code`: 6 digits from the authenticator app, or a recovery code. Without it the tool says a code is needed. An account that must first set up two-factor sign-in does it in the portal (Profile). Needed for approvals. |
| `platform_logout` | Ends that session. The agent token stays. |

## Deploy

`platform_deploy` starts a deployment. It needs `projectId` and `confirm: true`. Optional: `environmentId`, `environmentName`, `version`, `branch`, `commitSha`, `imageTag`, `gitPath`, `pullFromGit`, `metadata`.

It works only with a person's session (Developer, Tech lead, DevOps or Admin), not with an agent token. It is only offered by the local MCP server. See [Deploy from an assistant](setup.md#deploy-from-an-assistant).

## Errors

| Status | Meaning |
|---|---|
| 400 | The command is missing, needs `confirm: true` or a `reason`, or the `approvalId` belongs to a different command. |
| 401 | No credentials, or they expired. Set `PLATFORM_AGENT_TOKEN` or call `platform_login`. |
| 403 | Command refused, token lacks a permission, role too low, approval not yet approved or expired, or the action needs a person. |
| 404 | The approval or action does not exist, or is not yours. |
| 409 | The approval was already used, or someone else approved or rejected it first. |
| 410 | The action request expired. Ask again if it is still needed. |
| 502 | The action was approved but the change failed. `platform_action_status` shows why. |
| 504 | The call took longer than the MCP server's time limit. |

## How it works

- All tools return JSON text. Errors include `status` and the API's answer; a `401` also includes a hint.
- Tool results are redacted before the assistant sees them: tokens, passwords, cookies and keys become `[REDACTED]`.
- Checking a command that needs approval creates a pending request, or reuses the same token's existing pending request for that command. Pending requests expire after one hour. Approving resets the hour.
- Because `platform_run_command` checks the command again before running it, the second call for an approved command also opens a new pending request. It is harmless; reject it or let it expire.
- Commands run inside the API pod, without a shell, with a 60-second limit, 2 MB of output, and only `PATH`, `HOME`, `KUBECONFIG` and the Kubernetes service address in the environment.
- Mutating and destructive commands are recorded with their result. Every execution is written to the audit log as `agent_command.execute`.
- Every audit entry written for an agent names the agent and the person it acts for (`metadata.agent`, `metadata.onBehalfOf`, `metadata.actor`). Actions add `agent_action.request`, `agent_action.approve`, `agent_action.execute` and `agent_action.reject`, plus the normal entry of the change itself (for example `deployment.created`).
- An approved action runs through the same API route a person would use, as the person the agent acts for. No session token is created for it; a route that needs a fresh two-factor check refuses it.
- With `AGENT_COMMAND_DRY_RUN=1` on the API (and always in tests), commands are checked but not run; the result says `[dry-run]`.

## For developers / API

Permission names, as the API uses them:

| Portal label | Scope |
|---|---|
| Check commands against the policy | `commands:validate` |
| Run allowed commands | `commands:execute` |
| Read every project | `projects:read` |
| Read logs | `logs:read` |
| Read nodes and pods | `cluster:read` |
| Read the audit log | `audit:read` |
| Read install status | `bootstrap:read` |
| Read session replays (personal data) | `replays:read` (not in the default set) |
| Ask to deploy | `actions:deploy` (not in the default set) |
| Ask to roll back | `actions:rollback` (not in the default set) |
| Ask to change variables | `actions:env` (not in the default set) |
| Ask to change the deploy folder | `actions:deploy-folder` (not in the default set) |
| Ask to change autoscaling | `actions:autoscaling` (not in the default set) |

A token with `*` has every scope. Uploading source maps from CI needs the project-bound scope `errors:sourcemaps:<projectId>`; `projects:read` is not enough.

Tool to API mapping:

| Tool | API call |
|---|---|
| `platform_health` | `GET /api/health` |
| `platform_whoami` | `GET /api/agent-tokens/me` (agent token) or `GET /api/users/me` |
| `platform_bootstrap_status` | `GET /api/bootstrap/status` |
| `platform_list_projects` / `platform_get_project` | `GET /api/projects`, `GET /api/projects/:id` |
| `platform_search_logs` | `GET /api/logs/search` |
| `platform_list_pods` / `platform_list_nodes` | `GET /api/bootstrap/pods`, `GET /api/bootstrap/nodes` |
| `platform_get_pod_logs` | `GET /api/bootstrap/pods/:namespace/:podName/logs` |
| `platform_app_pods` / `platform_app_events` | `GET /api/projects/:projectId/environments/:environmentId/pods`, `.../events` |
| `platform_app_logs` | `GET /api/projects/:projectId/environments/:environmentId/pods/:pod/logs` |
| `platform_app_env_status` | `GET /api/projects/:projectId/environments/:environmentId/env-status` |
| `platform_audit_logs` | `GET /api/audit-logs` |
| `platform_run_command` | `POST /api/agent/commands/validate`, then `POST /api/agent/commands/execute` |
| `platform_list_pending_commands` | `GET /api/agent/commands/pending` |
| `platform_approve_command` / `platform_reject_command` | `POST /api/agent/commands/:id/approve`, `.../reject` |
| `platform_deploy` | `POST /api/deploy` |
| `platform_request_*` | `POST /api/agent/actions` with `type` `deploy`, `rollback`, `env.set`, `env.unset`, `deploy_folder.set` or `autoscaling.set` |
| `platform_action_status` | `GET /api/agent/actions/:id` or `GET /api/agent/actions` |
| `platform_list_deployments` | `GET /api/deployments/:projectId` |
| (portal) approve or reject an action | `GET /api/agent/actions/pending`, `POST /api/agent/actions/:id/approve`, `.../reject` |
| `platform_login` | `POST /api/auth/login` |

MCP resources:

| URI | Content |
|---|---|
| `platform://openapi` | The live API description from `GET /api/openapi.json`. |
| `platform://command-policy` | A short guide to risk levels and the approval flow (Markdown). This page is the complete list. |

Source of truth for the allowlist: [`platform/api/src/lib/command-guard.ts`](https://github.com/Mpratyush54/SERVER-automation/blob/master/platform/api/src/lib/command-guard.ts).
