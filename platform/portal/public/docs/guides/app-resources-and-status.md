# Container resources and app status

Set how much CPU and memory your app gets, and see why it is not running, without SSH or `kubectl`. Both live in a project's **Deployments** section, in each environment's row.

## Container resources

Each environment has a **Container resources** row next to Autoscaling. Set:

- **CPU request** and **memory request**: what the scheduler reserves for each container.
- **CPU limit** and **memory limit**: the most each container may use. A container above its memory limit is restarted (`OOMKilled`).

Use cores (`0.5`, `2`) or millicores (`500m`) for CPU, and `Mi` or `Gi` for memory. A request cannot be above its limit.

DevOps users and administrators can save. Project viewers can see the values. **Reset** goes back to the built-in values:

| Workload | Requests | Limits |
|---|---|---|
| Built from Git | 100m CPU, 128Mi | 1 CPU, 512Mi |
| Preview | 100m CPU, 128Mi | 500m CPU, 512Mi |

### Which workloads change

Cairn applies the values to the workloads it creates itself: apps built from Git (Build from Git) and branch previews. Saving rolls those pods onto the new values, and every later deploy uses them.

Workloads that Argo CD syncs from your repository are listed as **Set in your repo**, with the values they run with now. Change those in your manifests (`resources:` under each container). Cairn does not override them: Argo CD would put your manifest's values back on its next sync, and a per-app override only works for Helm and Kustomize sources, not for plain manifest folders.

### Quota and limits

Before saving, Cairn checks the values against the environment's LimitRange and ResourceQuota:

- **LimitRange**: each value must be within the minimum and maximum, and a limit no more than the allowed multiple of its request.
- **ResourceQuota**: the values times the pods that can run at once must fit in what other workloads leave. Pods that can run at once means the replicas (or the autoscaling maximum) plus a quarter more (rounded up) while a rollout replaces them.

When a value does not fit, Save is refused with the numbers, for example: `Memory limit 2Gi × 2 pods (replicas and rollout surge) needs 4Gi, but ResourceQuota "project-quota" leaves 3Gi of 4Gi (limits.memory) for this app.` Lower the value, reduce replicas, or ask an administrator to raise the quota.

An environment that was never deployed has no namespace yet: the values are stored and checked by Kubernetes at the first deploy.

The form also checks, while you type, whether the new values fit on the server, and shows `Won't fit: needs X more, Y free` when they don't. That is a warning; Save still works. See [Server capacity](capacity.md).

## App status

The **Runtime** row of each environment shows what is running:

- **Pods**: phase, ready state and restarts. A pod waiting for a server (`FailedScheduling`) says why, for example that there is not enough free CPU for its requests. For each container: running, waiting or terminated, with the reason (`CrashLoopBackOff`, `ImagePullBackOff`, `OOMKilled`), exit code and the last termination. Problems that need a change get a short explanation.
- **Events**: the environment's Kubernetes events, newest first: scheduling, image pulls, failed probes, quota. Show warnings only, or events about one pod.
- **Logs**: the last lines of one container. Choose **Previous container** to read the container that ran before the last restart; that is where a crash is logged. Output is capped at 512 KiB.
- **Variables**: for each workload, the variable names and where each comes from, and every Secret and ConfigMap it references: whether it exists and which referenced keys are missing.
- **Overrides** (`overrides` in the API answer): the Cairn variables the containers also set themselves, with the workload, the source (`env` or `envFrom`) and a fix. See [Which value your app gets](secrets-management.md#which-value-your-app-gets).
- **cairn-env** (`cairnEnv`): whether the Secret exists, its key names, names left out of it, and which workloads load it and need a restart to apply the latest variables.

Variables never show values. The one exception is the override check: for a plain Cairn variable, it shows the value the container uses when that is a literal `env` value or a ConfigMap value, and only to people who may read plain values. ConfigMaps are read to list their key names. Cairn does not read your own Secrets: a Secret shows as **missing** when a pod could not start because of it, **present** when a running pod uses it, and **unknown** otherwise. The Secrets Cairn writes itself (`cairn-sdk`, `cairn-registry`, `cairn-env`) show their key names.

Any project member can see this. An assistant using an agent token needs **Read every project**, and **Read logs** for logs.

## API

| Method | Path | Who |
|---|---|---|
| `GET` | `/api/projects/:projectId/environments/:environmentId/resources` | Project viewer |
| `PUT` | `/api/projects/:projectId/environments/:environmentId/resources` | DevOps or admin |
| `DELETE` | `/api/projects/:projectId/environments/:environmentId/resources` | DevOps or admin |
| `POST` | `/api/projects/:projectId/environments/:environmentId/resources/validate` | DevOps or admin |
| `GET` | `/api/projects/:projectId/environments/:environmentId/pods` | Project viewer |
| `GET` | `/api/projects/:projectId/environments/:environmentId/events?object=&type=Warning` | Project viewer |
| `GET` | `/api/projects/:projectId/environments/:environmentId/pods/:pod/logs?container=&previous=true&tailLines=500` | Project viewer |
| `GET` | `/api/projects/:projectId/environments/:environmentId/env-status` | Project viewer |

`PUT` body:

```json
{ "requests": { "cpu": "250m", "memory": "256Mi" }, "limits": { "cpu": "1", "memory": "1Gi" } }
```

`POST .../resources/validate` takes the same body, changes nothing and answers `{ ok, quotaError, capacity }` ([Server capacity](capacity.md#api)).

Changes are written to the audit log as `environment.resources.updated` and `environment.resources.reset`.

## MCP tools

The local MCP server has four read-only tools for the same views: `platform_app_pods`, `platform_app_events`, `platform_app_logs` and `platform_app_env_status`. See [What an AI assistant can do](../mcp/tools.md).
