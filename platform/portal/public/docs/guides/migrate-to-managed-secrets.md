# Moving to Cairn-managed secrets

Since v2.0.6 Cairn writes two Secrets into every environment: `cairn-registry` for pulling private images and `cairn-sdk` for the SDKs (see [Environment secrets and private images](environment-secrets.md)). Before that, you may have made your own, for example:

- a pull secret such as `ghcr-pull` holding your GitHub Container Registry login;
- an app secret holding `PLATFORM_URL` and `PLATFORM_SDK_TOKEN`, often written by a script in your repository such as `set-sdk-token.sh`.

Cairn can find these, switch your environments to its own copies, and then remove the old ones. It only changes things in the cluster and in Cairn. It never edits your repository: where a manifest has to change, it tells you which lines to change.

## What replaces what

| You made | Cairn replaces it with | Manifest change |
|---|---|---|
| A pull secret (e.g. `ghcr-pull`) for the same registry as the project's saved credential | Cairn's copy of `cairn-registry` under the **same name** ("Also create as") | None |
| A Secret with `PLATFORM_SDK_TOKEN` / `PLATFORM_URL` | `cairn-sdk` | Load `cairn-sdk` instead: `envFrom: [{ secretRef: { name: cairn-sdk } }]`, or point each `secretKeyRef` at `cairn-sdk` |

A pull secret that also holds logins for other registries, and an SDK secret that also holds other keys (for example `STRIPE_KEY`), are left as they are. So is a Secret that a deploy tool manages, such as Argo CD, Helm or Flux (it carries their labels or annotations): the tool would put its own copy back. The output says "managed by Argo CD, left alone"; change it where the tool gets it from, for example remove it from your repository once Cairn's copy exists. For the second kind, move your app to `cairn-sdk` and remove the `PLATFORM_*` keys from your Secret yourself.

Once your environments use `cairn-sdk`, you can stop running scripts like `set-sdk-token.sh`.

## In the portal

Open the project, then **Settings → Secrets you made yourself**, and select **Check environments**. For each environment Cairn lists:

- **Pull secrets** your workloads name in `imagePullSecrets` and whose images come from the saved registry. Select **Let Cairn manage ghcr-pull**: Cairn shows what will change, and after you confirm it adds the name to **Also create as** and writes it in every environment.
- **SDK secrets** your workloads read `PLATFORM_SDK_TOKEN` or `PLATFORM_URL` from, with the manifest lines to change.
- Secrets loaded whole with `envFrom`. Cairn can't tell from the portal whether they hold an SDK token, so it gives you the command that checks them.

The portal never replaces or deletes a Secret you made: Cairn's admission policy stops the API from touching Secrets it didn't create. If your own `ghcr-pull` is still in place after you adopt the name, Cairn leaves it and says so. Finish on the server with the command below.

## On the server: `platformctl secrets migrate`

Run it as root on a server node. It looks at every environment and changes nothing:

```bash
sudo platformctl secrets migrate --dry-run
```

```text
Hand-made Secrets that Cairn now manages (dry run: nothing was changed)

shop-production-3f9c0e1a2b4d5e6f (environment production)
  ghcr-pull: pull secret for ghcr.io, used by Deployment/web
    -> would replace with cairn-registry under the name ghcr-pull ("Also create as")
       manifests keep the name; Cairn writes and rotates it from the stored credential
  app-sdk: SDK secret (PLATFORM_SDK_TOKEN, PLATFORM_URL), used by Deployment/web
    -> change manifests to use cairn-sdk
       still referenced; change the manifest lines below, deploy, then run this again
       - Deployment/web, container app: `envFrom: [{ secretRef: { name: app-sdk } }]` -> `envFrom: [{ secretRef: { name: cairn-sdk } }]`

1 change(s) ready. Run `platformctl secrets migrate --apply` to make them (asks before changing anything).
```

`--namespace <name>` checks one environment, `--json` prints JSON. With `--apply`, `--json` prints one JSON document with the plan (`findings`) and what was done (`outcomes`), and nothing else; it needs `--yes`, because a question would break the JSON. `platformctl upgrade` prints a one-line notice pointing to this command when something needs doing: a Secret it can replace or delete, or manifest lines to change. Secrets it leaves alone don't trigger the notice.

When the plan looks right:

```bash
sudo platformctl secrets migrate --apply
```

It shows the plan again and asks you to type `yes` (`--yes` skips the question, for scripts). Then:

1. **Pull secrets** are replaced with Cairn's labelled copy under the same name, and the name is added to the project's **Also create as** names once the copy is in place (if that fails, your Secret is put back). Your Secret's own labels and annotations are kept; Cairn only adds its labels. A Secret of the same type is replaced in one step, so there is no moment without it, and a concurrent change makes the step fail without changing anything. An old `kubernetes.io/dockercfg` Secret has to be deleted and created again; if creating Cairn's copy fails, your Secret is put back. The copy is also written in the project's other environments that already have `cairn-registry`, next to it, so they can pull with that name before their next deploy. A Secret of that name there that Cairn did not create is left alone, and the output says so.
2. **SDK secrets** are deleted only when no Deployment, StatefulSet, DaemonSet, CronJob, Job or Pod uses them any more (checked again just before the delete), they hold nothing besides the `cairn-sdk` keys, and `cairn-sdk` exists in that environment. Until then, the output lists the manifest lines to change.
3. **The old SDK token** is revoked if it was a token Cairn issued for that project, and no other remaining Secret in any of the project's environments still carries it, also with `--namespace`. If an environment can't be checked, the token is kept and the output says so. Tokens are matched by their SHA-256, so the token itself never leaves the server. Use `--keep-tokens` if the token is also used outside the cluster, for example in CI.

Every change is written to the audit log (`secret_migration.alias_adopted`, `secret_migration.sdk_secret_deleted`, `sdk_token.revoked`, and `secret_migration.alias_rolled_back` if a rollback happened). If a change was made but its audit entry could not be written, the output shows a warning next to it and the command exits with an error.

Old ReplicaSets keep the Secret names of earlier revisions. If you roll a Deployment back to a revision from before the change, put the old Secret back first, or roll forward instead.

## What Cairn reads

- **The portal** reads only your Deployments and StatefulSets: which Secret names they use in `imagePullSecrets`, which keys they read with `secretKeyRef`, and which Secrets they load with `envFrom`. Kubernetes has no way to let the API see a Secret's key names without its values, so the API is not given any new access to Secrets.
- **`platformctl secrets migrate`** runs with the server's administrator access. It reads the names, types, labels and key names of Secrets in project environments, without their values. It reads a value only where it has to: the registry hosts in a pull secret, to compare them with `cairn-registry` (the logins are dropped at once); on `--apply`, the Secret it replaces, kept in memory to put it back if needed; and the token of an SDK secret it deletes, hashed at once to find it in Cairn, plus the tokens of the project's other Secrets that have a `PLATFORM_SDK_TOKEN` key, hashed at once to check that nothing else still uses it.
