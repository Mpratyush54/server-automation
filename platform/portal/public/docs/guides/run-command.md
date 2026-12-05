# Run a command in your app

Use **Run command** for one-off tasks such as a database migration, a seed script or a cache clear. You find it under each environment on the project page.

The command runs once, in a new container that Cairn starts from your app's current image. That container gets the same variables, Secrets (including `cairn-sdk`) and security settings as the app. Your running app is not touched, and the command keeps running if you close the page.

## Who can run commands

- Your role must be **DevOps**, **Tech Lead** or **Admin**, and you need Developer access or more to the project.
- You confirm each run with your authenticator app (a [two-factor step-up](mfa.md)). Stopping a run needs the same confirmation.
- Agent tokens and MCP clients cannot run commands.

## Arguments, not a shell

By default, Cairn splits what you type into arguments and runs the program directly. There is no shell: spaces separate arguments, quotes group them and a backslash escapes the next character. `$VARIABLES`, pipes, `&&` and wildcards are passed as plain text. The form shows the arguments it will send under the command box.

```text
npm run "seed all"   →   npm | run | seed all
```

To use pipes, `&&` or variables, tick **Run in shell**. Cairn then runs `/bin/sh -c "<your command>"`, so the image needs `/bin/sh`.

## Limits

| Limit | Value |
|---|---|
| Time limit | 1 to 60 minutes (default 10). Kubernetes stops the command when it runs out. |
| Output kept | The last 256 KiB |
| Arguments | Up to 64, each up to 4,096 characters |
| Runs at once | 3 per environment |

The command never restarts on failure. Cairn removes the finished container right away, and Kubernetes removes anything left after one day.

## History

Every run is saved with who started it, when, the command, the result (exit code) and the output. The history under the form shows the last 50 runs, and **Output** opens a run's output. Starting, finishing and stopping a run also go to the audit log (`app.command.run`, `app.command.finished` and `app.command.cancelled`).

Output can contain anything your command prints, so don't print secrets.

## Which workloads can run commands

You can pick any Deployment in the environment's namespace (in a preview environment, only this project's preview), and any of its containers. The new container copies from the Deployment:

- image, variables (`env` and `envFrom`), image pull Secrets
- security context, resources, node selector and tolerations, service account
- volumes from Secrets, ConfigMaps, `emptyDir`, the downward API and projected sources

Persistent volumes and host paths are not mounted, and init containers do not run. The container does not get a Kubernetes API token.

## API

All paths are under `/api/projects/{projectId}/environments/{environmentId}`.

| Method and path | What it does |
|---|---|
| `GET /commands/targets` | Workloads and containers you can run in |
| `GET /commands` | The last 50 runs, without output |
| `GET /commands/{runId}` | One run, with its output |
| `POST /commands` | Start a run. Body: `workload`, `container`, `argv` (an array of strings) or `shell: true` with `script`, and `timeoutSeconds` (10 to 3600, default 600). Needs a recent step-up. |
| `POST /commands/{runId}/cancel` | Stop a run. Needs a recent step-up. |

A started run returns `202` with its status (`pending`). Fetch it again until the status is `succeeded`, `failed`, `timed_out`, `cancelled` or `error`.
