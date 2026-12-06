# Store secrets and settings for your app

This page helps you keep API keys, passwords and other settings in Cairn instead of in your code. Open your project and go to **Configuration**. The **Variables** list there holds both plain settings and encrypted secrets.

## Add a secret

1. Open the project and go to **Configuration**.
2. Choose **Add variable**.
3. Enter a key, for example `STRIPE_API_KEY`, and the value.
4. Pick a scope: **Global (all environments)** or one environment, such as production.
5. Tick **Encrypt as secret** and save.

Without **Encrypt as secret** the value is stored as a plain setting, which anyone on the project can read. Use plain settings for things like `API_URL`, and secrets for anything private.

Keys may use letters, digits, `_`, `.` and `-`, and must start with a letter or `_`.

## Read the value in your app

Your app reads variables through the Cairn SDK. Each deploy writes `PLATFORM_URL` and an SDK token for the environment into the `cairn-sdk` Secret of its namespace; load it with `envFrom: [{ secretRef: { name: cairn-sdk } }]` (see [Secrets Cairn adds to each environment](environment-secrets.md)). Outside the cluster, use a server SDK token from the project's **Settings > SDK tokens**.

```js
import platform from '@mpratyush54/sdk-node';

await platform.init({
  projectName: 'my-api',
  platformUrl: process.env.PLATFORM_URL,
  sdkToken: process.env.PLATFORM_SDK_TOKEN,
  environmentName: 'production',
});

const stripeKey = platform.config('STRIPE_API_KEY');
```

The SDK loads all variables at startup and refreshes them every 30 seconds, so a changed value reaches the app without a restart. The app gets the global variables plus the ones for its own environment.

## Which value your app gets

Cairn variables reach your app in two ways:

- **`platform.config('KEY')`** reads them from Cairn while the app runs. It always returns Cairn's value, and a change arrives within 30 seconds without a restart.
- **The process environment** (`process.env.KEY` in Node, `os.environ['KEY']` in Python) gets them from the `cairn-env` Secret. Cairn writes it into each environment's namespace on every deploy and a few seconds after you change a variable. If that write fails, Cairn tries again within 30 minutes. It holds the same values `platform.config()` returns: shared variables, then the environment's own, plain and secret. Kubernetes reads it only when a container starts.

Workloads Cairn creates (source builds and previews) load `cairn-env` already, and restart on their own when it changes.

### Load variables into the container environment

For your own manifests, add `cairn-env` to the container's `envFrom`:

```yaml
spec:
  template:
    spec:
      containers:
        - name: app
          image: ghcr.io/acme/shop:1.4.2
          envFrom:
            - secretRef:
                name: cairn-env
                optional: true
            - secretRef:
                name: cairn-sdk
```

`optional: true` lets the pod start before the first deploy writes the Secret.

Your own workloads do not restart when a variable changes. Restart them to apply the change:

```bash
kubectl rollout restart deployment/<name> -n <namespace>
```

**Variables** shows **Restart needed** with this command when a running pod started before the last change.

Names that are not valid environment variable names (letters, digits and `_`, not starting with a digit), such as `database.pool_size`, are left out of `cairn-env`. **Variables** lists them. Read them with `platform.config()`, or rename them.

### Which source wins

Inside the container, Kubernetes picks the value of a name in this order:

1. An `env` entry in your Deployment or StatefulSet (`value` or `valueFrom`).
2. A Secret or ConfigMap loaded with `envFrom` **after** `cairn-env`. Among `envFrom` sources, the last one that has the name wins.
3. `cairn-env`.
4. Sources loaded with `envFrom` before `cairn-env`.

An `ENV` line in your image's Dockerfile loses to all of these.

Workloads Cairn creates list `cairn-sdk` after `cairn-env`, so `PLATFORM_URL` and the other `PLATFORM_*` keys always come from `cairn-sdk`.

For example, if your manifest sets `EMAIL_PROVIDER=brevo` in `env` and Cairn has `EMAIL_PROVIDER=ses`, then `process.env.EMAIL_PROVIDER` is `brevo` and `platform.config('EMAIL_PROVIDER')` is `ses`.

### See it in the portal

Pick an environment in **Variables**. Cairn checks the running Deployments and StatefulSets of that environment. A variable that another source sets, where that source wins over `cairn-env`, gets an **Overridden** badge. Under it you see which workload sets it, how (`env` or `envFrom`), and how to fix it. `cairn-env` itself is Cairn's value and is never flagged.

- For a plain variable, you see the value the container uses when it comes from a literal `env` value or a ConfigMap. You need permission to read plain values (developer or higher).
- For a secret, you only see whether the container's value is different. The value is never shown.
- Cairn does not read your own Secrets. When a workload loads one with `envFrom`, the list says so once: Cairn can't tell which names it sets.
- `ENV` lines baked into the image are not checked.

The **Shared** and **All** views don't run the check. Pick an environment.

### Fix it

Keep each setting in one place:

- Remove the name from the Deployment's `env`, or from the Secret or ConfigMap it loads.
- Or move that `envFrom` source before `cairn-env`.
- Or keep it in the manifest and delete it from Cairn, or give one of them another name.

The Node SDK logs one warning at startup that lists the Cairn variables the process environment sets with another value (names only):

```text
[platform] This Cairn variable is also set in the process environment with a different value: EMAIL_PROVIDER. ...
```

The SDK does not change which value wins: `platform.config()` always returns Cairn's value.

## See, change or undo a secret

- **See a value:** choose **Reveal** on the row. You are asked for a fresh two-factor code. See [Two-factor sign-in](mfa.md).
- **Change a value:** choose **Edit**, enter the new value and save. Leave the value empty to keep the current one.
- **Undo a change:** choose **History** on the row, then **Rollback** on the version you want. The rollback is saved as a new version, so you can undo it too.
- **Delete:** choose **Delete** on the row.

## Add many at once

Choose **Paste .env** and paste `KEY=VALUE` lines. Tick **Secret** for the lines that should be encrypted, then choose **Import**.

To copy all secrets of one environment out, choose **Export secrets**. You are asked for a fresh two-factor code.

## Who can do what

| Action | Needs |
|---|---|
| See keys | Any project member |
| Read plain values | Developer or higher on the project (`config.read`) |
| Add or change plain settings | `config.update` (tech lead, DevOps, admin) |
| Add or change secrets | `secrets.create` (tech lead, DevOps, admin) |
| Reveal or export secrets | `secrets.reveal` or `secrets.export`, plus a fresh two-factor code |
| Roll back a secret | `secrets.rollback` (DevOps, admin) |

Viewers see keys and types only. See [Permissions](../api-reference/configuration/permissions.md).

## How it works

- Secrets are encrypted on the server with AES-256-GCM before they are saved. The key is derived (SHA-256) from `SECRETS_ENCRYPTION_KEY`. The stored form is `iv:authTag:ciphertext`. The plain value is never saved. See [Secrets encryption](../api-reference/configuration/secrets-encryption.md).
- Plain settings are stored in the project configuration table. Secrets are stored in a separate `secrets` table in PostgreSQL. The **Variables** list shows both, merged. Turning a plain setting into a secret moves it to the encrypted store and removes the plain copy. Turning a secret into a plain setting needs `secrets.delete`, `secrets.reveal` and a fresh two-factor code.
- Every change to a secret saves the previous encrypted value to `secret_versions` first. A rollback copies an old version back and increases the version number. For example, if the current version is 5 and you roll back to 3, version 3's value becomes version 6.
- Deleting a secret is a soft delete: it is marked inactive.
- A global secret (no environment) is returned for every environment. A secret scoped to an environment is returned only for that environment.
- Only **server** SDK tokens can read variables. Browser tokens cannot. A token can only read its own project. Cairn's own credentials are never sent to the SDK, even if they were copied into a project.
- Secret values are not added to the app's Deployment itself. The app gets them from the SDK at run time, or from the `cairn-env` Secret when the Deployment loads it with `envFrom`.
- The SDK token is shown only once, when you create it.

### Audit log

| Action | Entry |
|---|---|
| Create | `secrets.create` |
| Update | `secrets.update` |
| Reveal | `secrets.reveal`, with key and environment |
| Delete | `secrets.delete` |
| Export | `secrets.export`, with the number of values |
| Bulk import | `secrets.import`, with the number of values |
| Rollback | `secrets.rollback` |

## For developers / API

The portal uses the merged variables API:

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/projects/:projectId/environment?environmentId=` | Merged list. Secrets are always masked. `global` or empty = global rows only. |
| `PUT` | `/api/projects/:projectId/environment/:key` | Write a plain setting or a secret (moves it between stores) |
| `DELETE` | `/api/projects/:projectId/environment/:key?environmentId=&type=plain\|secret` | Delete |

The secrets API (kept for SDK and CLI use):

| Method | Path | Needs |
|---|---|---|
| `GET` | `/api/projects/:projectId/secrets` | `secrets.list`. Values masked. |
| `POST` | `/api/projects/:projectId/secrets` | `secrets.create`. Creates, or updates and bumps the version. |
| `POST` | `/api/projects/:projectId/secrets/reveal` | `secrets.reveal`, fresh code. Body `{ key, environmentId }`. |
| `DELETE` | `/api/projects/:projectId/secrets/:secretId` | `secrets.delete` |
| `GET` | `/api/projects/:projectId/secrets/export/:environmentId` | `secrets.export`, fresh code. Returns `{ environmentId, secrets: "KEY=value\n..." }`. |
| `POST` | `/api/projects/:projectId/secrets/bulk` | `secrets.import` |
| `GET` | `/api/projects/:projectId/secrets/:secretId/versions` | `secrets.list` |
| `POST` | `/api/projects/:projectId/secrets/:secretId/rollback/:version` | `secrets.rollback` |

Create a secret:

```http
POST /api/projects/:projectId/secrets
Authorization: Bearer <token>
Content-Type: application/json

{ "key": "DATABASE_URL", "value": "postgresql://user:pass@host:5432/db", "environmentId": "<environment id>" }
```

Answer: `201 { "id": "...", "key": "DATABASE_URL", "environmentId": "...", "version": 1 }`. Omit `environmentId` for a global secret.

Bulk import:

```http
POST /api/projects/:projectId/secrets/bulk
Content-Type: application/json

{
  "environmentId": "<environment id>",
  "secrets": [
    { "key": "DATABASE_URL", "value": "postgresql://..." },
    { "key": "API_KEY", "value": "sk-prod-xxx" }
  ]
}
```

Answer: `{ "imported": 2, "results": [{ "key": "DATABASE_URL", "status": "updated", "version": 4 }, ...] }`.

The SDK reads `GET /api/sdk/config?projectId=<name or id>&environmentId=<name or id>` with a server SDK token. Environment names are resolved to IDs on this endpoint. The answer is a flat object of keys and values, plus a `telemetry` block.

Create an SDK token (DevOps or tech lead):

```http
POST /api/projects/:projectId/tokens
Authorization: Bearer <token>
Content-Type: application/json

{ "name": "production-token" }
```

Answer: `201` with `token` (`sdk_live_<32 hex characters>`) and `kind` (`server` by default, or `browser`).
