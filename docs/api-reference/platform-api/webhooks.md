# Webhooks API

Handle incoming webhooks from GitHub and GitLab, and auto-register webhooks for CI/CD integration.

---

## `POST` /api/webhooks/github

Receives GitHub webhook events. Supports `push` and `pull_request` events. Signature verification is performed using `x-hub-signature-256`.

**Events handled:**
- **Push to `main`/`master`:** Queues a source build when an environment builds on push from that branch; otherwise nothing is deployed.
- **Push to other branches:** Deploys a preview of the last image Cairn built for that branch and posts a ClickUp comment if the branch name contains a task ID. When no image was built for the branch (source builds off, or no environment builds it), the push is skipped and the reason is written to the audit log and the webhook response.
- **PR opened/synchronized:** Same as a push; a skipped preview is also saved as a Skipped deployment with its reason, shown in the history only with **Show skipped pushes**.
- **PR closed (unmerged):** Terminates the preview environment.

Preview containers run as a non-root user with `PORT=8080` and must listen on that port, like source-built workloads.

**Auth:** Bearer token (authenticated)

**Headers:**
```
x-hub-signature-256: sha256=...
x-github-event: push
```

**Example GitHub push payload (simplified):**
```json
{
  "ref": "refs/heads/main",
  "after": "abc123",
  "repository": {
    "clone_url": "https://github.com/org/my-app.git"
  }
}
```

**Response `200`** when an environment builds on push from this branch:
```json
{
  "success": true,
  "message": "Source build queued"
}
```

When no build runs for the push (builds are turned off, no environment builds on push, or the branch is not a deploy branch), no deployment is created. The push is recorded in the audit log as `webhook.push_ignored` with the reason:
```json
{
  "success": true,
  "deployed": false,
  "message": "Push received, not deployed: builds are turned off on this server"
}
```

---

## `POST` /api/webhooks/gitlab

Receives GitLab webhook events. Supports `Push Hook` and `Merge Request Hook` events. Token verification is performed using `x-gitlab-token`.

**Events handled:**
- **Push to `main`/`master`:** Queues a source build when an environment builds on push from that branch; otherwise nothing is deployed.
- **Push to other branches:** Deploys a preview of the last image Cairn built for that branch (or skips it with a reason, as for GitHub) and posts a ClickUp comment.
- **MR opened/updated:** Same as a push; a skipped preview is saved as a Skipped deployment (hidden unless **Show skipped pushes** is on).
- **MR closed/merged:** Terminates or marks the preview deployment.

**Auth:** Bearer token (authenticated)

**Headers:**
```
x-gitlab-token: shared-secret
x-gitlab-event: Push Hook
```

**Example GitLab push payload (simplified):**
```json
{
  "ref": "refs/heads/main",
  "after": "abc123",
  "project": {
    "http_url": "https://gitlab.com/org/my-app.git"
  }
}
```

**Response `200`** when an environment builds on push from this branch:
```json
{
  "success": true,
  "message": "Source build queued"
}
```

When no build runs for the push (builds are turned off, no environment builds on push, or the branch is not a deploy branch), no deployment is created. The push is recorded in the audit log as `webhook.push_ignored` with the reason:
```json
{
  "success": true,
  "deployed": false,
  "message": "Push received, not deployed: builds are turned off on this server"
}
```

---

## `POST` /api/cicd/register-webhook/:projectId

Auto-registers a webhook on GitHub or GitLab for a project. Detects the provider from the project's `repositoryUrl`. Requires DEVOPS or TECH_LEAD role.

**Auth:** Bearer token (DEVOPS, TECH_LEAD)

**GitLab Registration:** Creates a webhook with `push_events` and `merge_requests_events` enabled. Requires `GITLAB_TOKEN` environment variable.

**GitHub Registration:** Creates a webhook for `push` and `pull_request` events. Requires `GITHUB_TOKEN` and `GITHUB_WEBHOOK_SECRET` environment variables.

**Response `200` (GitLab):**
```json
{
  "success": true,
  "message": "Webhook registered on GitLab",
  "webhookUrl": "https://api.example.com/api/webhooks/gitlab"
}
```

**Response `200` (GitHub):**
```json
{
  "success": true,
  "message": "Webhook registered on GitHub",
  "webhookUrl": "https://api.example.com/api/webhooks/github"
}
```

**Error `400`:**
```json
{ "error": "No repository URL configured for this project" }
```

**Error `500`:**
```json
{ "error": "GitLab webhook registration failed: ..." }
```

---

## Error Codes

| Status | Error                       | Description                          |
|--------|-----------------------------|--------------------------------------|
| 401    | `Invalid signature`         | GitHub signature verification failed |
| 401    | `Invalid token`             | GitLab token verification failed     |
| 400    | `No repository URL...`      | Project has no repositoryUrl set     |
| 400    | `Unsupported repository...` | Only GitHub and GitLab are supported |
| 500    | `GITLAB_TOKEN not configured` | Missing env var for registration   |
| 500    | `GITHUB_TOKEN and...`       | Missing env vars for registration   |

---

## Related

- [Deployments API](deployments.md)
- [Projects API](projects.md)
- [Connect GitHub or GitLab](../../guides/git-providers.md)
- [Deploy an app](../../getting-started/deploy-your-app.md)
