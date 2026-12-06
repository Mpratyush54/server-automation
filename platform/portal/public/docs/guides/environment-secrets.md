# Secrets Cairn adds to each environment

Every environment of a project runs in its own Kubernetes namespace. Cairn creates that namespace, with its [isolation rules](namespace-isolation.md), as soon as the environment exists: development, staging and production when you create the project, before anything is deployed. It then writes three Secrets into the namespace, and writes them again on each deploy, so you don't have to create them by hand in each environment:

| Secret | Type | Contents | Used for |
|---|---|---|---|
| `cairn-sdk` | Opaque | `PLATFORM_URL`, `PLATFORM_SDK_TOKEN`, `PLATFORM_PROJECT_NAME`, `PLATFORM_ENVIRONMENT` | The Cairn SDKs in your app |
| `cairn-registry` | `kubernetes.io/dockerconfigjson` | Your registry login | Pulling private images |
| `cairn-env` | Opaque | The environment's variables, plain and secret | Reading variables from the process environment |

`cairn-registry` is only written after you save a registry credential for the project (see below). `cairn-env` is also rewritten a few seconds after you change a variable. Every 30 minutes Cairn also writes any of the three that is missing or out of date, for example after a failed write or a Secret deleted by hand. See [Which value your app gets](secrets-management.md#which-value-your-app-gets).

If you made pull or SDK secrets of your own before Cairn wrote these, see [Moving to Cairn-managed secrets](migrate-to-managed-secrets.md).

## cairn-sdk: the SDK token for the environment

`PLATFORM_SDK_TOKEN` is a server SDK token that only works for **this project and this environment**. SDK endpoints use the token's environment: when the app names no environment, it gets its own, and requests that name another environment are refused. The token stops working when its environment is removed. `PLATFORM_URL` is the API's address inside the cluster (`http://platform-api.platform.svc.cluster.local:3000`). The namespace network rules already allow apps to reach it. An administrator can point it somewhere else by setting `PLATFORM_SDK_URL` on the API.

`PLATFORM_PROJECT_NAME` and `PLATFORM_ENVIRONMENT` hold the project and environment names, so the SDK connects as the right project and environment without extra settings.

To use it, load the Secret in your Deployment:

```yaml
spec:
  template:
    spec:
      containers:
        - name: app
          image: ghcr.io/acme/shop:1.4.2
          envFrom:
            - secretRef:
                name: cairn-sdk
```

Your app then reads `process.env.PLATFORM_URL` and `process.env.PLATFORM_SDK_TOKEN` (Node) or `os.environ[...]` (Python), as in the [SDK quickstarts](../getting-started/node-sdk-quickstart.md). Workloads that Cairn generates itself (source builds and previews) already load `cairn-sdk`.

Cairn creates the token when the environment's namespace is set up and reuses it on every later deploy. It shows up in **Settings > SDK tokens** as `cairn-sdk (<environment>)`.

### Rotate the token

Open the project, go to **Settings > SDK secret per environment** and choose **Rotate** for the environment. You can also call the API:

```bash
curl -X POST -H "Authorization: Bearer $TOKEN" \
  https://api.example.com/api/projects/<projectId>/environments/<environmentId or name>/sdk-secret/rotate
```

Rotating revokes the old token immediately and writes a new one into `cairn-sdk`. Running pods keep the old value until they restart, so restart or redeploy the environment afterwards. If you revoke the token in **Settings > SDK tokens**, the next deploy creates a new one.

## cairn-registry: pull private images

If your images are in a private registry, such as a private GitHub Container Registry (`ghcr.io`) package, save a pull credential for the project once:

1. Create a token that can only read packages. On GitHub, use a classic personal access token with the `read:packages` scope, or a fine-grained token with read access to the packages.
2. Open the project, go to **Settings > Private image registry (pull secret)**, and enter the registry (`ghcr.io`), your GitHub username and the token in **GitHub token (read:packages)**. A link to the form: `/projects/<projectId>?tab=registry`.

You can also use the API:

```bash
curl -X PUT -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"registryHost":"ghcr.io","username":"octocat","token":"<read:packages token>"}' \
  https://api.example.com/api/projects/<projectId>/registry-credential
```

When you save, Cairn writes `cairn-registry` into every environment right away, deployed or not. The response lists the result per environment. An environment whose namespace isn't ready yet gets it within 30 minutes, or on its next deploy. Cairn also adds `cairn-registry` to the `imagePullSecrets` of the namespace's `default` ServiceAccount, so pods from your own manifests pull with it and need no changes.

### Manifests that name their own pull secret

Kubernetes only applies the ServiceAccount's pull secrets to pods that list no `imagePullSecrets` of their own. If your manifests (for example the ones Argo CD syncs from your repository) already say

```yaml
imagePullSecrets:
  - name: ghcr-pull
```

enter `ghcr-pull` in **Also create as (optional)**. Cairn then writes the same credential under that name too, in every environment, and your manifests work unchanged. You can list up to five names, separated by commas. In the API, send `"extraSecretNames": ["ghcr-pull"]`. Instead, you can also change the manifests to use `cairn-registry`, or drop `imagePullSecrets` so the ServiceAccount's applies.

Cairn labels these copies `platform.io/registry-alias: "true"`. It never overwrites or deletes a Secret of that name that it didn't create. If one exists, the save and the deploy show a warning and leave it alone: delete it, or remove the name from the list. Removing a name from the list deletes Cairn's copy.

Cairn uses a list of names rather than reading your Deployments for the names they use, because the list works before the first sync, covers every kind of workload, and never writes a credential under a name meant for a different registry.

### Change or remove the credential

The token is stored encrypted, the same way as project secrets, and Cairn never shows it again. To replace it, save a new one. To change only the username or the extra names, leave the token empty: the saved token is kept. **Remove credential** deletes it from the project, removes `cairn-registry` and the extra names from every environment, and removes `cairn-registry` from the ServiceAccount.

### Why a stored token is needed

Cairn's GitHub App can read repositories, but GitHub App installation tokens can't pull container packages owned by a personal account. A token with `read:packages` from the account that owns the package works for both personal and organization packages.

## Who can change these

- Saving or removing the registry credential and rotating SDK tokens needs the DevOps or Tech Lead role (admins can always do it) and DevOps access to the project. AI agent tokens can't change them.
- Users with DevOps access to the project can see which registry and username are saved. No one can see the token.

## When a project is deleted

Deleting a project revokes all of its SDK tokens, including the ones in `cairn-sdk`, and deletes the stored registry credential. Both Secrets are removed along with the project's namespaces.

## Permissions Cairn needs in the cluster

In project namespaces only, the API can read, update and delete the Secrets named `cairn-sdk` and `cairn-registry`, and it can read and update the ServiceAccount named `default`. For the extra names it can create, update and delete Secrets, but not read or list them. Admission policies (`platform-project-secrets`, `platform-project-serviceaccounts`) limit these Secrets to their fixed type and keys, allow updates and deletes of other names only for Secrets that already carry the `platform.io/registry-alias` label, and only let the API add or remove the `cairn-registry` entry on the ServiceAccount.
