# Deployments API

Deploy, rollback, terminate, restart, and scale application deployments.

**Deployment Statuses:** `pending`, `building`, `deploying`, `deployed`, `failed`, `rolled_back`, `terminated`, `expired`, `superseded`

Each environment has one current release: its newest `deployed` row. When a newer deployment succeeds, the older `deployed` rows become `superseded`. A deploy of a branch records the commit Argo CD synced in `commitSha`.

---

## `GET` /api/deployments/:projectId

Lists all deployments for a project, ordered by creation date descending.

**Auth:** Bearer token (any authenticated user)

Rows that never ran are left out: pushes that started no build or deploy, pull requests that got no preview, and pending rows older versions created for such pushes. Add `?includeSkipped=true` to include them (the portal's **Show skipped pushes**). Every ignored push is still in the audit log as `webhook.push_ignored`.

`metadata.trigger` says where a deploy came from when it was not the portal: `ci` for a deploy through an agent token or SDK token (`metadata.triggeredVia` names the token), or for an Argo CD auto-sync that changed the running images (`metadata.images` lists them); `assistant` for a connected AI assistant. The history shows these as **Deployed by CI** and **Deployed by assistant**.

**Response `200`:**
```json
[
  {
    "id": "uuid",
    "projectId": "uuid",
    "environmentId": "uuid",
    "version": "1.0.0",
    "branch": "main",
    "commitSha": "abc123",
    "imageTag": "my-app:latest",
    "status": "deployed",
    "deployedById": "uuid",
    "previewUrl": null,
    "deployedAt": "2026-07-01T12:00:00.000Z",
    "createdAt": "2026-07-01T12:00:00.000Z"
  }
]
```

---

## `POST` /api/deploy

Triggers a new deployment. Creates a deployment record and runs the deploy process asynchronously:

- **Preview environments** are created on-the-fly and deployed via K8s manifests.
- **Staging/Production** environments are deployed via ArgoCD with status polling (up to 3 minutes).
- On success, an SMTP notification is sent to all DEVOPS users (if SMTP is configured).
- If the branch contains a ClickUp task ID, a preview comment is posted and the task is linked.

**Auth:** Bearer token (DEVOPS, TECH_LEAD, DEVELOPER)

**Request Body:**
```json
{
  "projectId": "uuid",
  "environmentId": "uuid",
  "environmentName": "staging",
  "version": "2.0.0",
  "branch": "feature/new-feature",
  "commitSha": "def456",
  "imageTag": "my-app:2.0.0",
  "gitPath": "k8s-preview"
}
```

| Field           | Type   | Required | Description                              |
|-----------------|--------|----------|------------------------------------------|
| projectId       | uuid   | yes      | Project to deploy                        |
| environmentId   | uuid   | no       | Target environment (omit for preview)    |
| environmentName | string | no       | Use `preview` to create a preview env    |
| version         | string | no       | Semantic version (default: `1.0.0`)      |
| branch          | string | no       | Git branch (default: `main`)             |
| commitSha       | string | no       | Git commit SHA (default: `unknown`)      |
| imageTag        | string | no       | Docker image tag (default: `latest`)     |
| gitPath         | string | no       | Deploy folder in the repository. Saved as the environment's deploy folder. Omit it to keep the saved folder (or the Argo CD application's current path). Must be relative, without `..` |

**Response `201`:**
```json
{
  "id": "uuid",
  "projectId": "uuid",
  "environmentId": "uuid",
  "version": "2.0.0",
  "branch": "feature/new-feature",
  "status": "pending",
  "previewUrl": null,
  "createdAt": "2026-07-01T12:00:00.000Z"
}
```

Before the deploy starts, the environment's host is checked against other environments and projects. A host that is already used returns `409` with `code: "host_conflict"`, a message naming the owner and a `conflicts` list. An invalid `gitPath` returns `400` with `code: "invalid_deploy_folder"`.

When an Argo CD deploy fails or times out, the deployment's `metadata` contains:

| Field            | Description |
|------------------|-------------|
| `error`          | The full message: summary and reasons |
| `failureSummary` | For example `ArgoCD sync failed` or `ArgoCD sync timed out after 3 minutes (...)` |
| `failureReasons` | Argo CD's operation message, failed resources, error conditions and health, plus the pod-level reason, each listed once |
| `argo`           | Sync, health, operation phase, message and revision at the end of the deploy |

Argo CD's own syncs (automatic, webhook or polling) are listed as deployments with `metadata.source: "argocd-sync"`. They also carry `automated`, `initiatedBy`, `syncStartedAt`, `syncPhase` and `argoMessage`, plus `error` and `failureReasons` when the sync failed.

---

## `POST` /api/projects/:projectId/deploy/validate

The deploy form's check before submit. It does not change anything. **Auth:** developer access to the project.

**Request Body:** `{ "environmentId": "uuid", "gitPath": "k8s-preview" }` (`gitPath` is optional)

**Response `200`:**
```json
{
  "ok": false,
  "deployFolder": "k8s-preview",
  "savedDeployFolder": "k8s",
  "folderError": null,
  "host": "shop-dev.example.com",
  "conflicts": [
    { "host": "shop-dev.example.com", "source": "cairn", "environmentName": "production", "projectName": "shop",
      "message": "Host shop-dev.example.com is already used by the production environment of this project. ..." }
  ],
  "capacity": { "fits": false, "message": "Won't fit: needs 1.5 CPU more, 920m CPU free.", "pods": 5,
    "needs": { "cpu": 1.5, "memory": 671088640 }, "free": { "cpu": 0.92, "memory": 10737418240 },
    "display": { "needs": { "cpu": "1.5 CPU", "memory": "640Mi" }, "free": { "cpu": "920m CPU", "memory": "10Gi" } } }
}
```

`capacity` says whether the rollout (each workload's replicas plus the rolling-update surge) fits in the cluster's free CPU and memory. It is a warning and never makes `ok` false; it is `null` when the cluster could not be read. See [Server capacity](../../guides/capacity.md).

---

## `PUT` /api/projects/:projectId/environments/:environmentId/deploy-folder

Sets the environment's deploy folder. **Auth:** devops access to the project.

**Request Body:** `{ "deployFolder": "k8s-preview" }`. Use `null` or an empty string to clear the folder. The environment then keeps the path its Argo CD application already has.

**Response `200`:** `{ "id": "uuid", "deployFolder": "k8s-preview", "applied": "updated" }`. `applied` is `updated` when the existing Argo CD application now uses the folder, `next-deploy` when there is no application yet, `kept` when the folder was cleared, and `error` when the application could not be updated (the folder is still used from the next deploy on).

---

## `POST` /api/deployments/:id/terminate

Terminates a deployment by setting its status to `terminated`. Requires DEVOPS, TECH_LEAD, or DEVELOPER role. Audit-logged.

**Auth:** Bearer token (DEVOPS, TECH_LEAD, DEVELOPER)

**Response `200`:**
```json
{
  "id": "uuid",
  "status": "terminated",
  "terminatedAt": "2026-07-01T12:00:00.000Z"
}
```

---

## `POST` /api/deployments/:id/restart

Restarts the pods of the environment's current release, whichever row of that environment is given. No status changes. Answers `409` when nothing runs in the environment. Requires DEVOPS role. Audit-logged as `deployment.restarted`.

**Auth:** Bearer token (DEVOPS)

**Response `200`:**
```json
{
  "message": "Restart triggered",
  "deployment": {
    "id": "uuid-of-the-current-release",
    "status": "deployed",
    "metadata": { "lastRestartAt": "2026-12-29T10:00:00.000Z" }
  }
}
```

---

## `PATCH` /api/deployments/:id/scale

Scales a deployment by updating its replica count in metadata. Requires DEVOPS role. Audit-logged.

**Auth:** Bearer token (DEVOPS)

**Request Body:**
```json
{
  "replicas": 5
}
```

**Response `200`:**
```json
{
  "id": "uuid",
  "metadata": {
    "replicas": 5
  }
}
```

---

## `POST` /api/rollback

Rolls back the environment's current release to the release before it. Only the current release can be rolled back (`409` otherwise). The target is the newest earlier `deployed` or `superseded` release that is not the one running now; releases already `rolled_back` are skipped. A rollback counts from the release it restored, so a second rollback goes further back. The target must have a pinned commit: otherwise the answer is `409` with `code: "rollback_target_unpinned"`. When the new rollout succeeds, the release it replaced is marked `rolled_back`. Requires DEVOPS or TECH_LEAD role and a `reason`. Audit-logged.

**Auth:** Bearer token (DEVOPS, TECH_LEAD)

**Request Body:**
```json
{
  "deploymentId": "uuid-of-the-current-release",
  "reason": "Latency regression"
}
```

**Response `201`:**
```json
{
  "newDeployment": {
    "id": "uuid",
    "version": "1.0.0",
    "status": "pending",
    "metadata": { "rollbackFrom": "uuid-of-the-current-release", "rollbackTarget": "uuid-of-the-earlier-release" }
  },
  "operationId": "op-uuid"
}
```

---

## Error Codes

| Status | Error                        | Description                          |
|--------|------------------------------|--------------------------------------|
| 404    | `Project not found`          | Invalid projectId                    |
| 404    | `Environment not found`      | Invalid environmentId                |
| 404    | `Deployment not found`       | Invalid deployment ID                |
| 400    | `invalid_deploy_folder`      | `gitPath` is absolute, contains `..` or invalid characters |
| 409    | `host_conflict`              | Another environment or project already uses the host |
| 409    | `rollback_target_unpinned`   | The earlier release has no recorded commit |

---

## Related

- [Projects API](projects.md)
- [Webhooks API](webhooks.md)
- [Databases API](databases.md)
