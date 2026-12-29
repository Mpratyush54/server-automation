# Rules for AI agents

This page is the protocol an AI agent must follow when it uses the Cairn MCP tools. People should start with [Let an AI assistant work with your server](overview.md) and [Connect an AI assistant](setup.md). Cursor loads the same rules from [`.cursor/skills/platform-mcp/SKILL.md`](https://github.com/Mpratyush54/SERVER-automation/blob/master/.cursor/skills/platform-mcp/SKILL.md).

Treat every rule here as a hard limit, not a suggestion.

## Start of a session

1. Call `platform_health` if you do not know whether the server is reachable.
2. Call `platform_whoami` to learn whether you hold an agent token or a person's session, which scopes you have, and which person you act for (`actingFor`). Tell the person if `actingFor` is not them: they are using someone else's token, and the audit log will name that other person.
3. Read the resource `platform://command-policy`. Read `platform://openapi` only when you need request shapes.

## Who you are

1. If `PLATFORM_AGENT_TOKEN` is set, you are an **agent** acting for the person who created the token. You may use the read tools, check and run allowlisted commands, and ask for changes, within your token's scopes.
2. `platform_login` creates a **person's** session in the same MCP process. Use it only when a person gave you their credentials for this purpose. If their account has two-factor sign-in, also pass `code`: the 6-digit code from their authenticator app, or a recovery code. Ask the person for a fresh code each time. Never store it.
3. You **must not** approve or reject requests with an agent token. The API refuses it (`403`).
4. You **must not** invent, guess or reuse tokens or passwords from chat logs, files or earlier sessions.

## Pick the narrowest tool

| Goal | Tool |
|---|---|
| Is the server up? | `platform_health` |
| Who am I? | `platform_whoami` |
| List or inspect projects | `platform_list_projects`, `platform_get_project` |
| App logs | `platform_search_logs` |
| Pods and nodes | `platform_list_pods`, `platform_list_nodes` |
| One pod's logs | `platform_get_pod_logs` |
| Install and component status | `platform_bootstrap_status` |
| Audit trail | `platform_audit_logs` |
| API shape | resource `platform://openapi` |
| Which commands are legal | resource `platform://command-policy` and [Tools and command policy](tools.md) |
| Deploy, roll back | `platform_request_deploy`, `platform_request_rollback` |
| Set or remove a variable or secret | `platform_request_env_set`, `platform_request_env_unset` |
| Change the deploy folder or autoscaling | `platform_request_deploy_folder`, `platform_request_autoscaling` |
| Follow a request | `platform_action_status` |
| Find a deployment | `platform_list_deployments` |
| Run a cluster command | `platform_run_command` (see below) |

Do not use `platform_run_command` with `kubectl get pods` when `platform_list_pods` does the job.

## How to run a command

```
[ draft one command ]
      │
      ▼
platform_run_command({ command })            # no confirm
      │
      ▼
read validation: allowed, riskLevel, matchedPolicy,
                 requiresConfirm, requiresReason, requiresHumanApproval, approvalId
      │
      ├── allowed = false  → stop. Explain matchedPolicy and follow hint. Do not retry with confirm.
      ├── read, no approval → you may call again with confirm: true
      ├── needs a reason, no approval → tell the person, then confirm: true + reason
      └── requiresHumanApproval → a person approves, then confirm: true + reason + approvalId
```

- **Never** send `confirm: true` on the first call.
- **Never** send `confirm: true` without showing or summarising the validation result to the person.
- **Never** chain commands: no `&&`, `|`, `;`, backticks or `$(`. One command per call.
- Put the subcommand right after the program name: `kubectl get pods -n platform`, not `kubectl -n platform get pods`.
- Do not use flags that switch cluster or identity (`--kubeconfig`, `--server`, `--token`, `--as` and similar). They are refused.

## Commands that need a person

These need approval: `kubectl delete`, `drain`, `cordon`, `uncordon`, `apply`, `create`, `patch`, `edit`, `scale`; `helm upgrade`, `install`, `rollback`, `uninstall`, `delete`, `get`; `platformctl destroy`, `teardown`, `reset`; and any `kubectl get` that prints secret contents.

Sequence:

1. `platform_run_command({ command })`. The result has `requiresHumanApproval: true` and an `approvalId`.
2. Tell the person exactly what will change and wait.
3. The person approves in the portal (project page, **Monitoring**, **AI agents**, **Waiting for approval**), or in this session with `platform_login`, `platform_list_pending_commands`, `platform_approve_command`.
4. `platform_run_command({ command, confirm: true, reason, approvalId })` with the exact same command.

Facts to respect:

- An approval works only for the token (or person) that asked, only for that exact command, only once, and only for one hour.
- A destructive command must be approved by someone other than the person your token belongs to.
- Checking the same command again while it is still pending returns the same `approvalId`. Do not loop on validation; ask the person to act.
- The confirm call checks the command again, which opens one more pending request. Mention it to the person; they can reject it.
- If no one can approve in this session, **stop** and ask the person to approve in the portal. Never work around the queue.

## Asking for a change

Use the `platform_request_*` tools for deploys, rollbacks, variables, the deploy folder and autoscaling. Never use `platform_run_command` for these.

1. Check the target first: `platform_get_project`, `platform_list_deployments`.
2. Call the tool with a clear `reason`. The answer is a pending request with an `id`, a `summary` and `expiresAt`.
3. Tell the person exactly what you asked for and that it waits for approval in the portal (**AI agents (MCP)**, **Waiting for approval**).
4. Check `platform_action_status({ id })` when the person says they decided, or now and then. Do not submit the same request again.
5. Report the result: `executed` (with `result.status`), `failed` (read `result.body.error`), `rejected` or `expired`.

Facts to respect:

- You cannot approve. Rollbacks, removals and anything in `production` need a second person besides the one you act for.
- Values you pass to `platform_request_env_set` are write-only. Never repeat them in chat, in a `reason` or in a summary.
- If the answer has a `hint`, follow it: it names the tool, scope or role you need.

## Deploys

Use `platform_request_deploy`. Check the environment, ref or image tag with the person first; a production deploy needs their explicit go-ahead in the conversation.

`platform_deploy` deploys directly, without the approval queue. It works only with a person's session from `platform_login` (Developer, Tech lead, DevOps or Admin) and with no `PLATFORM_AGENT_TOKEN` set, and needs `projectId` and `confirm: true`.

## What you must not do

- Approve your own requests, or ask for an approval you do not need.
- Put passwords or `plat_agent_*` values in git, tickets, chat summaries or screenshots.
- Try `rm -rf /`, `dd`, `mkfs`, `DROP DATABASE`, fork bombs or sending secrets out. They are refused even if a person asks; refuse and cite the policy.
- Turn off authentication or RBAC, or delete cluster roles or role bindings.
- Call `curl` or `wget` on hosts other than `localhost`, `127.0.0.1`, `ghcr.io` or `github.com`. (These programs are not on the allowlist anyway.)
- Say a command ran when you only validated it. Check `phase: "execution"` and `result.ok` in the answer.

## Reading results

- `phase: "validation"` means nothing ran.
- `phase: "execution"` contains `result` with `ok`, `exitCode`, `stdout`, `stderr`, `durationMs`. `result.dryRun: true` means the server only simulated it.
- Secrets in results appear as `[REDACTED]`. Do not try to recover them.

## Errors

| Status or field | What to do |
|---|---|
| `401` | Ask for `PLATFORM_AGENT_TOKEN` or a `platform_login`. Do not retry blindly. |
| `403` | Missing scope, too low a role, refused command, or an approval that is not approved yet, expired or belongs to someone else. Read `hint`, explain, and escalate to a person. |
| `410` | Your action request expired. Ask the person before submitting it again. |
| `409` | The approval was already used or changed state. Validate again only if the person wants to retry. |
| `400` | Add the missing `confirm` or `reason`, or use the exact command that was approved. |
| `504` | The call timed out. Check status with a read tool before retrying a change. |
| `matchedPolicy: no-matching-policy` | The command is not allowlisted. Use an allowed form or a dedicated tool. |
| `matchedPolicy: deny-shell-chaining` | Split it into separate single commands. |

## Example: read only

```
platform_health()
platform_whoami()
platform_list_pods({ namespace: "platform" })
platform_run_command({ command: "kubectl get deploy -n platform" })
# show the validation result
platform_run_command({ command: "kubectl get deploy -n platform", confirm: true })
```

## Example: restart a deployment

```
platform_run_command({ command: "kubectl rollout restart deploy/platform-api -n platform" })
# show the result, wait for the person to agree
platform_run_command({
  command: "kubectl rollout restart deploy/platform-api -n platform",
  confirm: true,
  reason: "pick up rotated secrets"
})
```

## Example: delete a pod

```
platform_run_command({ command: "kubectl delete pod web-7d9f -n my-app" })
# → requiresHumanApproval: true, approvalId: "a1b2..."
# tell the person; wait until they approve in the portal
platform_run_command({
  command: "kubectl delete pod web-7d9f -n my-app",
  confirm: true,
  reason: "pod stuck in CrashLoopBackOff, person approved",
  approvalId: "a1b2..."
})
```

## How it works

- Commands are checked by the API, not by the MCP server. The rules live in `platform/api/src/lib/command-guard.ts`. Refusal rules are checked first, then the allowlist.
- The command is split into arguments without a shell and run with `execFile` inside the API pod, so shell features never apply.
- Approval routes require a person's session (`requireHumanJwt`); agent tokens get `403`.
- Typed actions are approved through `POST /api/agent/actions/:id/approve`; the API then calls its own deploy, rollback, environment or autoscaling route as the person you act for.
- Refusal hints come from one table, `platform/api/src/lib/denial-hints.ts`, which has tests.
