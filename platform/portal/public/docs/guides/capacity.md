# Server capacity

Cairn warns you before the server fills up, and says why a pod is waiting.

Kubernetes starts a pod only on a server where its CPU and memory **requests** fit next to the requests of the pods already there. It does not look at how busy the server is: a server can be almost idle and still have no room, because the pods on it reserved everything. Requests, not use, decide whether the next pod starts.

## Where to look

- **Dashboard > Capacity**: two bars, CPU and memory reserved on all servers. The dashboard also lists it under *needs attention* when pods are waiting for room or 90% or more is reserved. From 75% the bar turns amber.
- **Settings > Capacity**: administrators and DevOps users see each server's allocatable CPU and memory, what pods reserved (requests), what they may use at most (limits), the pod count, and the pods waiting for room with the scheduler's reason. Other people see the totals only.

*Allocatable* is what a server can hand out to pods after the system's own share. *Limits* may add up to more than 100%: Kubernetes allows that, but pods then compete for CPU, and when memory runs short the busiest ones are stopped (`OOMKilled`).

## Warnings before a change

These forms check whether the change fits before you save or deploy:

| Form | What is counted |
|---|---|
| **Deploy** | Each workload at its replica count plus the rollout surge. Before the first deploy, one pod at the environment's container resources. |
| **Container resources** | The workloads Cairn builds, restarted at the new requests, at their replica count plus the rollout surge. |
| **Autoscaling** | Each workload at the maximum replicas plus the rollout surge, at its current requests. |

The rollout surge is the extra pods a rolling update starts before it stops old ones: a quarter of the replicas, rounded up, unless the Deployment sets `maxSurge` (none for `Recreate`). What the current pods already reserve is subtracted.

When it does not fit, the form says so, for example `Won't fit: needs 3.5 CPU more, 920m CPU free.` It is a warning: you can still save or deploy, and the new pods wait in *Pending* until room frees up. A pod also has to fit on one server, so a change can have no room even when the total looks big enough. The namespace's ResourceQuota is different: when the quota does not allow the change, saving is refused (see [Container resources and app status](app-resources-and-status.md#quota-and-limits)), and the form shows that message before you save.

To make room: lower CPU and memory requests or replicas, stop something you don't need (an old preview, for example), or add a server.

## Pods waiting for a server

A pod the scheduler cannot place stays *Pending* with a `FailedScheduling` event. Cairn explains it:

- in the environment's **Runtime** panel, on the pod: *Waiting for room on the server: not enough free CPU for this pod's requests.* followed by the scheduler's own message (`0/1 nodes are available: 1 Insufficient cpu.`);
- in the deploy history: a deploy that times out includes the reason, and a deploy marked deployed while some pods still wait shows it under its status.

## API

| Method | Path | Who |
|---|---|---|
| `GET` | `/api/cluster/capacity` | Any signed-in user: details for admin and DevOps, a summary for others |
| `POST` | `/api/projects/:projectId/deploy/validate` | Project developer; the answer has `capacity` |
| `POST` | `/api/projects/:projectId/environments/:environmentId/resources/validate` | DevOps or admin |
| `POST` | `/api/projects/:projectId/environments/:environmentId/autoscaling/validate` | DevOps or admin |

The two `validate` endpoints under an environment take the same body as the `PUT` they belong to and change nothing. They answer `{ ok, quotaError, capacity }`; `ok` is false only when the quota would refuse the change. `capacity` is `{ fits, needs, free, pods, message, display }`, or `null` when the cluster could not be read.

`GET /api/cluster/capacity` for an administrator:

```json
{
  "detail": true,
  "level": "full",
  "percent": { "cpu": 77, "memory": 38, "cpuLimits": 408, "memoryLimits": 75 },
  "nodes": [{ "name": "node-1", "ready": true, "schedulable": true, "pods": 23, "podLimit": 110,
    "allocatable": { "cpu": "4", "memory": "16Gi" }, "requested": { "cpu": "3080m", "memory": "6Gi" }, "limits": { "cpu": "16320m", "memory": "12Gi" },
    "percent": { "cpu": 77, "memory": 38, "cpuLimits": 408, "memoryLimits": 75 } }],
  "total": { "allocatable": { "cpu": "4", "memory": "16Gi" }, "requested": { "cpu": "3080m", "memory": "6Gi" }, "limits": { "cpu": "16320m", "memory": "12Gi" }, "free": { "cpu": "920m", "memory": "10Gi" } },
  "pending": [{ "namespace": "shop-dev", "name": "web-7d9-x2k", "message": "0/1 nodes are available: 1 Insufficient cpu.", "short": ["cpu"], "since": "2026-12-05T10:00:00.000Z" }],
  "pendingCount": 1
}
```

Others get `{ "detail": false, "level", "percent", "nodes": <count>, "pendingCount" }`. `level` is `ok`, `high` (75% or more reserved) or `full` (90% or more, or pods waiting).

Cairn reads nodes and pods with the list rights it already has for the Infrastructure page; no new permissions are needed. Each API replica reuses one listing for 15 seconds, so the numbers can be that old.
