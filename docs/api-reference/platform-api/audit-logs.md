# Audit Logs API

View audit logs for all user actions and search application logs.

---

## `GET` /api/audit-logs

Returns audit log entries, newest first. Requires DEVOPS or TECH_LEAD role. A Tech Lead sees only entries of the projects they belong to.

Audit logs track actions such as user creation, project updates, deployments, secret access, and role changes.

**Auth:** Bearer token (DEVOPS, TECH_LEAD)

**Query Parameters:**
| Param     | Type   | Description |
|-----------|--------|-------------|
| limit     | number | Entries per page, 1 to 200 (default: 100) |
| before    | string | Cursor from the previous page's `X-Next-Cursor` header |
| projectId | uuid   | Only entries of this project |
| action    | string | Exact action, or a prefix: `deploy` matches `deploy.started` |

The body is an array. When more entries exist, the response has an `X-Next-Cursor` header. Pass it as `before` to get the next page. A bad cursor returns `400` with `{ "error": "invalid_cursor" }`.

**Response `200`:**
```json
[
  {
    "id": "uuid",
    "userId": "uuid",
    "action": "project.created",
    "targetType": "Project",
    "targetId": "uuid",
    "metadata": {},
    "ipAddress": "192.168.1.100",
    "performedAt": "2026-07-01T12:00:00.000Z"
  },
  {
    "id": "uuid",
    "userId": "uuid",
    "action": "user.invited",
    "targetType": "User",
    "targetId": "uuid",
    "metadata": {
      "email": "newuser@pratyushes.dev",
      "role": "developer"
    },
    "ipAddress": "192.168.1.100",
    "performedAt": "2026-07-01T11:59:00.000Z"
  }
]
```

---

## `GET` /api/logs/search

Searches application logs stored in MongoDB. Returns matching logs with pagination.

**Auth:** Bearer token (any authenticated user)

**Query Parameters:**
| Param         | Type   | Description                            |
|---------------|--------|----------------------------------------|
| projectId     | uuid   | Filter by project                      |
| environmentId | string | Filter by environment                  |
| serviceName   | string | Filter by service name                 |
| level         | string | Filter by log level (e.g., `ERROR`)    |
| search        | string | Text search in log message             |
| limit         | number | Max results (default: 50)              |
| offset        | number | Pagination offset (default: 0)         |

**Response `200`:**
```json
{
  "logs": [
    {
      "_id": "mongo-id",
      "projectId": "uuid",
      "environment": "production",
      "serviceName": "api",
      "level": "ERROR",
      "message": "Connection timeout",
      "timestamp": "2026-07-01T12:00:00.000Z"
    }
  ],
  "total": 42
}
```

---

## Error Codes

| Status | Error | Description |
|--------|-------|-------------|
| 400    | `...` | Query error |

---

## Related

- [Metrics API](metrics.md)
- [Monitoring Guide](/docs/guides/monitoring)
- [Search logs, traces and metrics](../../guides/observability.md)
