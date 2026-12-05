# Deploy an app

This page helps you deploy your app from Git to one of your project's environments.

By default Cairn deploys the Kubernetes files in your repository, using an image you have already built, for example with GitHub Actions or GitLab CI. Argo CD keeps the environment in sync with those files. That is what this page covers.

Want Cairn to build the image from your source code instead? That is an opt-in feature your server administrator turns on; see [Build from Git](../guides/builds.md).

## What your repository needs

A folder with your Kubernetes files. Cairn looks in `k8s` unless you choose another folder for the environment (see [Deploy folder per environment](#deploy-folder-per-environment)). At minimum, add a Deployment and a Service that listens on **port 80**. Cairn points the environment's address at that Service.

```text
your-repo/
  k8s/
    kustomization.yaml
    deployment.yaml
    service.yaml
```

```yaml
# k8s/kustomization.yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - deployment.yaml
  - service.yaml
```

```yaml
# k8s/service.yaml
apiVersion: v1
kind: Service
metadata:
  name: shop
spec:
  selector:
    app: shop
  ports:
    - port: 80
      targetPort: 8080
```

```yaml
# k8s/deployment.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: shop
spec:
  replicas: 1
  selector:
    matchLabels:
      app: shop
  template:
    metadata:
      labels:
        app: shop
    spec:
      securityContext:
        runAsNonRoot: true
        runAsUser: 65532
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: app
          image: ghcr.io/acme/shop:1.0.0
          ports:
            - containerPort: 8080
          securityContext:
            allowPrivilegeEscalation: false
            capabilities:
              drop: ["ALL"]
```

Leave out `namespace`. Cairn puts each environment in its own namespace. Containers must run as a non-root user, as in the example, because project namespaces use the Kubernetes "restricted" security level. See [Namespace isolation](../guides/namespace-isolation.md).

A working example lives in the repository at [`examples/sdk-demo/k8s`](https://github.com/Mpratyush54/server-automation/tree/master/examples/sdk-demo/k8s). Push these files to your repository before you deploy.

## Deploy

1. Open your project and go to **Deployments**.
2. In **Deploy**, choose the **Environment**, for example `development`.
3. Choose a **Branch or tag** and a **Commit**. Leave the commit as it is to ship the newest one.
4. If this environment's files are not in `k8s`, open **Advanced** and enter the folder in **Deploy folder**. Cairn saves it for this environment.
5. Select **Deploy**.

Before anything starts, Cairn checks the deploy folder and the environment's domain and shows any problem in the form. The progress shows each step: apply the files, wait until the app is healthy, then finish. A deploy fails as soon as Argo CD reports that the sync failed. A deploy that is not healthy within about three minutes is also marked as failed. Either way, history shows the reason.

## Deploy folder per environment

Each environment remembers the folder its Kubernetes files are in. In a monorepo, development can use `k8s-preview` while production uses `k8s`.

- Set it under **Settings** > **Deploy folder per environment**, or enter it once in the deploy form. A folder entered in the form is saved for that environment.
- Every later deploy, rollback, sync and push to the branch uses the saved folder. Leave the field empty to keep the folder the environment uses now. Cairn never switches it back to `k8s` by itself.
- Saving a new folder in settings also points the environment's Argo CD application at it right away.
- The folder must be a path inside the repository, such as `k8s-preview` or `deploy/preview`. Absolute paths and `..` are refused.

## Domain already used

Two environments cannot serve the same domain. Before a deploy, Cairn compares the environment's domain with the domains of your other environments and projects, and with the Ingresses in their namespaces. If another environment already uses the domain, the deploy is refused and the message names that environment and its project, for example:

```text
Host shop.example.com is already used by the production environment of this project.
```

Give one of the environments another domain, or remove the host from the other environment's files, then deploy again. Cairn cannot see hosts that are claimed outside the namespaces it manages. If one of those clashes, Argo CD's sync fails and history shows the Ingress controller's message.

When it succeeds, open the environment's address from **Environments** on the same page.

## Roll back or redeploy

- **History** lists every deploy. Select **Rollback** to go back to an earlier one.
- When a deploy fails, history shows why. For Argo CD deploys this is Argo CD's own message (the sync result, the resources that failed and the health status), along with the pod problem when there is one, such as an image that cannot be pulled. You do not need to open the cluster to find the cause.
- Argo CD also syncs on its own, for example after a push to the branch it follows. Those syncs appear in history as **Argo CD auto-sync** (or **Argo CD sync**), with their commit, result and message. Each sync appears once.
- **Releases** lists your repository's tagged releases. Select **Deploy** next to one to ship it.

## Preview a branch

A preview environment gives a branch its own short-lived address, so others can try a change before it is merged. See [Preview environments](../guides/preview-environments.md).

## Details

- **Which commit is used.** An explicit branch or commit wins. Otherwise the project's Git revision setting is used, then the repository's default branch. See [Branches and Argo CD](../guides/gitops-branches.md).
- **Sync and refresh.** The project's Argo CD panel shows sync and health, and lets you refresh or sync an environment by hand.
- **Logs and metrics.** Once your app runs, see [Monitoring and alerts](../guides/monitoring.md).
- **Before going live.** Work through the [Production checklist](../guides/production-checklist.md).
- **AI assistants.** Claude, Cursor or another assistant can read your project and ask to deploy or roll back. You approve each change. See [Connect an AI assistant](../mcp/setup.md).
