# Secrets Cairn adds to each environment

Every environment of a project runs in its own Kubernetes namespace. On each deploy, Cairn writes two Secrets into that namespace, so you don't have to create them by hand in each environment:

| Secret | Type | Contents | Used for |
|---|---|---|---|
| `cairn-sdk` | Opaque | `PLATFORM_URL`, `PLATFORM_SDK_TOKEN`, `PLATFORM_PROJECT_NAME`, `PLATFORM_ENVIRONMENT` | The Cairn SDKs in your app |
| `cairn-registry` | `kubernetes.io/dockerconfigjson` | Your registry login | Pulling private images |

`cairn-registry` is only written after you save a registry credential for the project (see below).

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

Cairn creates the token on the first deploy of an environment and reuses it on every later deploy. It shows up in **Settings > SDK tokens** as `cairn-sdk (<environment>)`.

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
2. Open the project, go to **Settings > Private image registry**, and enter the registry (`ghcr.io`), your username and the token.

You can also use the API:

```bash
curl -X PUT -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"registryHost":"ghcr.io","username":"octocat","token":"<read:packages token>"}' \
  https://api.example.com/api/projects/<projectId>/registry-credential
```

Cairn writes `cairn-registry` into every environment that has already been deployed. Environments that haven't been deployed yet get it on their first deploy. Cairn also adds `cairn-registry` to the `imagePullSecrets` of the namespace's `default` ServiceAccount, so pods from your own manifests pull with it and need no changes.

Kubernetes only applies the ServiceAccount's pull secrets to pods that list no `imagePullSecrets` of their own. If your manifests set `imagePullSecrets`, add `- name: cairn-registry` to that list.

The token is stored encrypted, the same way as project secrets, and Cairn never shows it again. To replace it, save a new one. **Remove credential** deletes it from the project, removes `cairn-registry` from every environment, and removes it from the ServiceAccount.

### Why a stored token is needed

Cairn's GitHub App can read repositories, but GitHub App installation tokens can't pull container packages owned by a personal account. A token with `read:packages` from the account that owns the package works for both personal and organization packages.

## Who can change these

- Saving or removing the registry credential and rotating SDK tokens needs the DevOps or Tech Lead role (admins can always do it) and DevOps access to the project. AI agent tokens can't change them.
- Users with DevOps access to the project can see which registry and username are saved. No one can see the token.

## When a project is deleted

Deleting a project revokes all of its SDK tokens, including the ones in `cairn-sdk`, and deletes the stored registry credential. Both Secrets are removed along with the project's namespaces.

## Permissions Cairn needs in the cluster

In project namespaces only, the API can read, update and delete the Secrets named `cairn-sdk` and `cairn-registry`, and it can read and update the ServiceAccount named `default`. Admission policies (`platform-project-secrets`, `platform-project-serviceaccounts`) limit these Secrets to their fixed type and keys. They also only let the API add or remove the `cairn-registry` entry on the ServiceAccount.
