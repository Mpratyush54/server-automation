# Changelog

## v2.0.10 (2026-12-29)

v2.0.10 includes everything listed under v2.0.9 below. v2.0.9 was not promoted to Latest, so upgrade straight to v2.0.10.

### Fixed
- **Pushes and previews.** Creating or linking a project with a GitLab repository now registers its push webhook, and the project's **Configuration** page has **Check webhook** and **Register webhook** with the current status. When two pushes land close together, the newer commit is the one that deploys. Closing a pull or merge request, merged or not, removes its preview, a merged merge request preview reads as ended, a push with no new commits no longer adds a duplicate preview, and preview addresses start with `https://`.
- **Rollback and Restart.** A second rollback goes further back instead of returning to the release you just left. Restart restarts the release running now and no longer changes a deployment's status. Both buttons show only on the environment's current release, and older successful releases read *Superseded*. Rollbacks go to the exact commit that was deployed; a release with no recorded commit can't be rolled back to, and the message says so.
- **Build and run errors.** Build failures say what went wrong (invalid branch, builds turned off, no registry, or the Git provider's answer). **Run command** says why a run did not start, and the failed run stays in the history. The CI/CD templates page shows the Helm and manifest files again.
- **Signing in.** A wrong current password on **Profile** shows a message under the field instead of signing you out. A deactivated account is signed out with a plain message. After your session ends, or when you open a link while signed out, signing in takes you back to that page, including through GitHub or GitLab sign-in and the two-factor step. The confirm-it's-you dialog tells people without two-factor sign-in how to set it up instead of asking for a code. The MCP `platform_login` tool works with two-factor sign-in.
- **Buttons match permissions.** The portal shows only what your role can do: project member controls, SDK tokens, Git and ClickUp settings, and the Users page (DevOps users can no longer pick the Admin role or edit admins; tech leads can view the page). A project can no longer lose its last owner. The pending approvals badge counts every request you can still approve.
- **Project page follows links.** Search, the notification bell and links to another project, tab, error issue or uptime check now open what they point to, without a reload, and nothing from the previous project stays on screen. On-call notifications open the matching incident.
- **Resolved errors come back.** An error that happens again after you resolve it reopens the issue and alerts you, even in the same release. Ignoring an issue closes its alert.
- **Log retention.** The per-project log retention setting now also deletes old logs from Cairn's own log store, not only from Loki.
- **Monitoring filters.** Deploy markers and web vitals follow the environment filter.
- **`platformctl status`** no longer fails on optional parts you did not install (such as Argo CD), and reports a server that is not ready. **`platformctl seed`** fails clearly when the API is down or the admin sign-in does not work, and the install summary then says how to check and reset the password. Patch upgrades run when only automatic upgrades are on, and the summary lists only what was installed.
- **Upgrades.** `platformctl upgrade` no longer refuses when it starts while the 15-minute auto-update job is starting; it waits for that job instead. A service pod that is not ready still stops the upgrade.
- **Setup pages.** The bootstrap page shows Argo CD as configured only when it runs, and lists the real minimum memory and disk with the recommended sizes. The public status page shows each component's last check, uptime over 24 hours and 7 days, and average response time.

### Changed
- The old **/deployments** and **/services** pages are removed and open **Projects**. Each project's page has its deployments, and apps live under Projects.
- `platformctl --config` is removed. It was accepted but never used.
- Docs: the `platformctl` reference lists every command and global flag, and outdated install, bootstrap and status page notes are corrected.

## v2.0.9 (2026-12-29)

### Added
- **Email from Cairn.** Admins set up one mail server under **Settings > Email**. Presets cover Amazon SES (by region), SendGrid, Mailgun, Postmark, Resend, Google Workspace and Microsoft 365, and **Send test email** mails you. Cairn can now email new users a sign-in link, tell you when your deploy fails, and send alerts to project members. Each person picks what they get under **Profile > Email me when**. Admins and DevOps users who turn on the deploy emails get them for every project, since they can open every project. Saving or turning off email needs a recent two-factor confirmation, and changing the server, port or username asks for the password again. Settings from `SMTP_*` environment variables take precedence over the page and make it read-only. The page lists the SPF, DKIM, MAIL FROM and DMARC records to add. See [operations/email.md](operations/email.md).
- **Domains and DNS.** Before a project domain change is saved, Cairn checks through public DNS that each new address points to this server. If one doesn't, it shows what each address points to now, with **Check again** and **Save anyway**. Each environment can have its own custom domain (not one of Cairn's own addresses, such as the portal, `api.` or `grafana.`, and not one another environment uses), and its **Domain and certificate** panel shows whether the HTTPS certificate is ready or why it is still pending. **Settings > DNS records** lists every record this install needs (apps, portal, email, backups) with a live check and copy buttons. Cairn never changes your DNS provider. See [guides/domains-and-dns.md](guides/domains-and-dns.md).
- **Server capacity.** The dashboard shows how much CPU and memory is reserved on your servers and warns when pods are waiting for room. **Settings > Capacity** lists each server's allocatable, reserved and limits for administrators. Before a change that has no room, the deploy form, container resources and autoscaling say `Won't fit: needs X, Y free`. The check counts replicas and the rollout surge, and you can still go ahead. Pods stuck in *Pending* explain why in the pod status and the deploy history. See [guides/capacity.md](guides/capacity.md).
- **Moving to Cairn-managed secrets.** If you made your own pull secret (such as `ghcr-pull`) or SDK secret before Cairn wrote `cairn-registry` and `cairn-sdk`, project settings now find it from your workloads, under **Secrets you made yourself**. A pull secret can be taken over by Cairn under the same name. For an SDK secret, you get the exact manifest lines to change. `sudo platformctl secrets migrate` replaces or removes the old Secrets on the server, keeping their labels and annotations, and `platformctl upgrade` says when there is something to do. Secrets that Argo CD, Helm or Flux manage are left alone, and an old SDK token is revoked only when no environment of the project still carries it. `--json --apply` prints only JSON and needs `--yes`. Your repository is never changed. See [guides/migrate-to-managed-secrets.md](guides/migrate-to-managed-secrets.md).
- **Variables in a `cairn-env` Secret.** Each environment gets a `cairn-env` Secret holding its variables, updated on every deploy and a few seconds after a variable changes. Writes from several API replicas, or a deploy during a sync, never put back an older copy. Apps Cairn builds load it and restart when it changes; your own manifests can add `envFrom: [{ secretRef: { name: cairn-env } }]`. **Variables** marks a variable as *Overridden* when something else in the manifest wins over it, and says when a restart is needed. Names that can't be environment variables are skipped and listed. The Node SDK warns at startup when `process.env` disagrees with a Cairn variable. See [guides/secrets-management.md](guides/secrets-management.md).
- **Deployed by CI.** Deploys from an agent or SDK token or an approved agent action, and Argo CD syncs that change the running image, read *Deployed by CI* in the history with the commit and image. A deploy started from a signed-in session never does.
- **Backups on the project page.** The project's **Backups** card now shows every member whether the project's databases are in the nightly backup, when the last backup ran and whether it passed, and the window you can restore to. Taking a manual backup stays with DevOps users. **Settings > Recovery backups** lists the most recent backup runs under **Recent backups**.
- **Stale backup warning.** When nightly backups are on but none has finished in the last 36 hours, the dashboard, **Settings**, the setup checklist and the project page say *No backup in the last N days*. The checklist item becomes **Check backups run**.

### Fixed
- **Heatmaps with a consent banner.** Heatmaps now start when a visitor gives consent after the page has loaded: call `setConsent({ heatmaps: true })`, as for replay. The decision is remembered on the next visit. Revoking consent stops collection at once.
- **Empty Heatmaps panel.** The panel now says why it is empty: the SDK has not reported heatmaps on, the project's privacy settings block analytics, no visitor has consented yet, or data is on its way. The Replays and Heatmaps panels show how many sessions replay records (1 in 10 by default).
- **Dashboard warning after a failed deploy.** When the last deploy failed but Argo CD now reports the app healthy and in sync, the dashboard says *Healthy now* and drops it from *Needs attention*.
- **Skipped pushes filled the deploy history.** Pushes that start no build or deploy no longer show in the history. This happens, for example, when *Build from source on push* is off because CI builds the image. **Show skipped pushes** brings them back, and they stay in the audit log.
- **Raw error codes.** Messages like `step_up_required` now read as plain sentences, with a button where there is something to do (confirm it's you, open settings).
- `platformctl harden --auto` prints a one-line summary when it succeeds.
- **Project page.** The Argo CD status on the overview shows the worst environment and names it, and production comes first. **New database** lets you pick the environment (it used to send the database type), adds the database to the Databases table with its name, host and environment (never the password), and refuses an environment the project doesn't have. Storage **Download** works again, **View logs** in the topology works for every project member, and autoscaling on an environment that was never deployed says *Not deployed yet* instead of failing. Global search finds the Capacity, Usage and costs, Backups, DNS records, License and Upgrade settings.
- **Metrics, usage and dashboard numbers.** Memory, CPU, request counts, latency and error rates come from what the Node SDK measures for the app's own process. Anything not reported shows "—" or *No data* instead of a made-up value. The database **Test** button is now **Check** and shows the SDK's last report. Bandwidth on the usage page works whenever the monitoring stack is installed (existing installs get it with `platformctl upgrade`), memory GB-hours no longer count a replaced pod as running all day, storage quota alerts match the usage page, and the dashboard shows who deployed each app and leaves out skipped pushes.
- **SDK data in the portal.** Browser API metrics from the React and Angular SDKs now arrive, grouped by route. The log level filter matches levels in any case (`warn` finds `WARNING`), SDK logs keep their service name and reach Loki when it is set up, and the release comparison counts new errors correctly. Crashes caught by the React error boundary and the Angular error handler show on the Errors page, which now also lists **Bug reports**. Heatmaps work without the observability profile once the environment has a domain. In the Node SDK, `storage.signedUrl()` returns a signed link (or a clear error when the store can't sign), raw uploads of JSON and form files arrive intact, and paths like `/2fa` are no longer rewritten.
- **Platform alerts reach admins.** Backup, restore-test, WAL archiving, Longhorn and disk alerts now notify Admin and DevOps users in the portal and by email, with one *Resolved* notice when they clear. Existing installs get this with `platformctl upgrade`.
- **Clearing integration settings.** Saved integration values (GitHub, GitLab, ClickUp and others) can now be cleared, and saved tokens have a **Remove** button. Changes reach every API replica within seconds, without a restart.
- **Status page.** SMTP shows as configured when it is set under **Settings > Email**. Each service's health comes from its own pods, finished jobs no longer count, and optional services that aren't installed say *Not installed*.
- **Audit log.** Tech leads see all of their project's entries even when other projects are busier, **Load more** pages back through older entries, and the IP address is shown. The API accepts `projectId`, `action`, `limit` and `before`.
- **Restore test wording.** Settings, the setup checklist and the home page no longer say Cairn tests a restore every night. A restore test runs when you start one, and Settings reminds you when none has run in the last 30 days.

### Changed
- **Audit log details** (from v2.0.8). Each entry lists its details as labelled values instead of raw JSON.
- The old DevOps **Email** list under Settings is replaced by the admin-only **Settings > Email** page. Mail servers saved before keep working, including ones that were never marked as the default.
- The always-empty **/metrics** page is removed and now opens **Observability**. Per-project resources are on the project's **Monitoring** tab.
- Security updates: Go 1.26.12; mongoose 9.13 (MongoDB driver 7.9) in the API and the Node SDK, which now needs Node.js 20.19 or later; Node 22.24.0 base image for the API; the API image's kubectl is built with golang.org/x/net 0.64.0 and golang.org/x/text 0.44.0.

## v2.0.8 (2026-12-05)

### Fixed
- **Audit log details.** Each entry now lists its details as labelled values, such as *Environment: production* or *Duration: 1.5 s*, instead of raw JSON behind a **Show** link. Actions read as words with their code underneath, people are shown by name, and dates in local time.

## v2.0.7 (2026-12-05)

### Added
- **Run a command in an environment.** Each environment card has **Run command** for one-off tasks such as migrations, seeds or clearing a cache. The command runs in a short-lived copy of the app with the same image, variables and secrets, never inside the running pods. You choose a time limit (up to an hour), and every run is kept in a history with who started it, the exit code and the output. It needs the Admin, DevOps or Tech lead role and a recent two-factor confirmation. See [guides/run-command.md](guides/run-command.md).
- **Container resources and app status per environment.** Set CPU and memory requests and limits for the apps Cairn builds and for previews, checked against the namespace's quota before anything changes. A new **Runtime** panel shows pods and why they restart, recent events, any container's logs (including the one that crashed), and whether every variable's Secret or ConfigMap exists, without showing values. AI assistants get matching read-only tools. See [guides/app-resources-and-status.md](guides/app-resources-and-status.md).
- **AI assistants can ask for changes.** Through MCP, an assistant can request a deploy, a rollback, a variable change, a new deploy folder or new autoscaling limits. Nothing changes until a person approves the request in the portal, and the change then runs as the person the assistant acts for. Rollbacks, removing variables and anything in production need a second person. Refusals now say what to do instead. See [mcp/tools.md](mcp/tools.md).
- **AI agents page and personal tokens.** A new **AI agents (MCP)** menu entry lets anyone create their own agent token, copy setup steps for Claude Code, Cursor, VS Code and other clients, see their tokens and approve waiting requests. Personal tokens expire after 90 days by default. See [mcp/setup.md](mcp/setup.md).
- **Backups from the portal and the installer.** Choose where backups go, create the encryption key, set the nightly time, back up now and run a restore test from **Settings > Backups**. `platformctl provision` also offers nightly encrypted backups. Portal server tasks are off until an admin runs `sudo platformctl host-operations enable`. See [operations/backups.md](operations/backups.md).
- **Upgrade from the portal.** Admins see a banner when a new release is available, and with portal server tasks turned on they can upgrade from **Settings > Upgrade** with a typed confirmation and a live log. Otherwise the page shows the command to run on the server. See [operations/upgrades.md](operations/upgrades.md).
- **Deploy folder per environment.** Each environment remembers the repository folder it deploys from, set in the deploy form or under project settings. Deploys and Argo CD syncs no longer reset it to `k8s`.
- **Extra names for the registry pull secret.** If your manifests name their own pull secret (for example `ghcr-pull`), list it under **Also create as** and Cairn writes the credential under that name too.

### Fixed
- **Staging showed "Baseline not applied".** Every environment now gets its namespace, isolation rules and Secrets when it is created, not on its first deploy, and existing installs are fixed in the background.
- **Domains used by two environments.** A deploy whose domain another environment already uses is refused with a message naming that environment, instead of failing later in Argo CD. SDK registration skips creating its Ingress in that case.
- **Why a deploy failed.** Argo CD deploys fail as soon as the sync fails and show Argo CD's own reasons together with the pod reasons. Syncs Argo CD starts by itself now appear in the deploy history.
- **Quota overrides reset on deploy.** Deploys and SDK registration kept resetting a project's resource quota to the defaults; overrides set under Usage now stay in place.
- **SSH password sign-in after install.** The installer turns off SSH password sign-in early in provisioning, when a working SSH key is present, so a later failure no longer leaves it on. `--skip-ssh-hardening` keeps the provider's settings.
- **Pod DNS on restricted networks.** Pods now use the server's own DNS servers instead of public ones, and the installer checks that pods can resolve names before it continues. See [troubleshooting/pod-dns.md](troubleshooting/pod-dns.md).
- **Redis streams in the Node SDK.** Stream consumer groups, `LMOVE` and scripts get the project's key prefix automatically, so they no longer fail with `NOPERM`.
- **Installer logs.** The installer no longer writes credentials to its logs, keeps its logs readable by root only, and removes temporary files that held them. `platformctl upgrade` tidies files left by older releases. `provision --backup-credentials-file` reads backup keys from a file and deletes it.
- **Agent tokens follow their owner.** An agent token never does more than its owner's current role allows and sees only the owner's projects. Role changes apply at once, and removing or deactivating the owner stops their tokens.

### Changed
- Release bundles retry image downloads that hit a registry rate limit.

## v2.0.6 (2026-12-05)

### Added
- **SDK settings in every environment.** Each deploy writes a `cairn-sdk` Secret into the environment's namespace with `PLATFORM_URL`, `PLATFORM_SDK_TOKEN`, `PLATFORM_PROJECT_NAME` and `PLATFORM_ENVIRONMENT`. The token works only for that project and environment, is reused across deploys, and can be rotated from project settings. Deployments Cairn generates load it automatically; your own manifests can use `envFrom: [{ secretRef: { name: cairn-sdk } }]`. See [guides/environment-secrets.md](guides/environment-secrets.md).
- **Private registry images.** Save one registry credential per project (host, username, read-only token) in project settings. Cairn stores the token encrypted and writes a `cairn-registry` pull secret into every environment, attached to the namespace's default ServiceAccount, so private GitHub Container Registry images pull in development, staging and production alike.
- **Redis client and pub/sub in the Node SDK.** `client.db.redis.client` returns the Redis client. Channel names get the project's prefix automatically and have it removed from received messages, so `subscribe('orders')` works under the project's Redis permissions. The Node SDK fixes ship in SDK 2.9.1.
- **More outbound ports.** Operators can set `internetPorts` in the namespace baseline settings file to let apps reach ports other than 80 and 443 (for example 587 for email). See [guides/namespace-isolation.md](guides/namespace-isolation.md).

### Fixed
- **Redis `NOPERM … 'info'` in app logs.** The Node SDK no longer runs a Redis readiness check that project Redis users are not allowed to run.
- **Node SDK environment.** The SDK reads `PLATFORM_ENVIRONMENT` and `PLATFORM_URL` when they are not passed to `init()`, so an app in production no longer receives the development databases.
- **Deployments marked Deployed while broken.** Argo CD, source and preview deploys now fail with a message that says what to fix when pods cannot pull their image, crash-loop, run as root under the non-root policy ("add `USER node`"), or are rejected by pod security or the resource quota. Before, some showed **Deployed** and others waited three minutes for "readiness timed out".
- **Branch and pull request previews.** With builds turned off, previews tried to run an image that was never built and sat in ImagePullBackOff. A preview now runs the last image Cairn built for that branch, or is skipped with the reason shown. Previews deployed from the portal wait until they start, previews listen on `$PORT` (8080) like other workloads, their links include the project, and closing a pull request removes the preview.
- **App Service lookup.** When no Service matches the app, the deploy fails and lists the Services it found, instead of routing traffic to a Service named `sdk-demo`. The Ingress uses the Service's own port.
- **Redis sign-in after a Redis restart.** Credentials from older releases could replace the current ones when Redis users were re-created, so apps lost access. The current credentials now always win.

## v2.0.5 (2026-12-05)

v2.0.3 and v2.0.4 were tagged but not promoted. v2.0.3's Angular SDK lockfile from a dependency refresh failed to install; v2.0.4's end-to-end tests hit connections that ingress-nginx closed while reloading. v2.0.5 is the same product with the lockfile restored and the tests retrying such requests once.

### Fixed
- **Connecting GitHub.** After GitHub created the App, the portal mistook GitHub's one-time code for a sign-in code: it signed the admin out ("Sign-in link expired") and the App was never saved, so each retry created another App on GitHub. The settings page now finishes the connection.
- **Private repositories in Argo CD.** Projects whose repository is covered by the connected GitHub App now get an Argo CD repository credential built from the App, so the first deploy of a private repository no longer fails with "could not read Username". The credential is removed when the project is unlinked or deleted, or the App no longer covers the repository.
- **"Sync now".** The request Cairn sends to start an Argo CD sync used the wrong patch format and was rejected (HTTP 400), so deploys waited for Argo CD's own polling.
- **Database settings in the Node SDK.** After `platform.init({ databases: [...] })`, `platform.config('MONGO_URI')`, `MONGO_DB` and the `POSTGRES_*` / `REDIS_*` settings are filled in. The API also returns database settings saved under either the environment's name or its id.
- **Node SDK from ES modules.** `import platform from '@mpratyush54/sdk-node'`, `import { platform } from …` and `(await import(…)).default` now give the client directly (SDK 2.8.0). `require()` keeps working.
- **Deploy history.** A push that does not start a build or deploy no longer adds a "Pending" entry that never runs. Old stuck entries are marked as never run, and Rollback/Restart are hidden for them.
- **Host hardening on providers that enable SSH passwords.** Cairn's SSH settings are written to `/etc/ssh/sshd_config.d/00-cairn-hardening.conf`, which sshd reads first, so a provider file such as Hostinger's `50-cloud-init.conf` can no longer turn password sign-in back on. Provider files are not edited. If a setting still loses, the error names the file and line.
- **Grafana.** The provisioned Alertmanager data source showed "Plugin unavailable" (Grafana 12+ has no server-side support for it). It is no longer provisioned, and existing installs have it removed. Alert routing and silences stay in the portal.

### Changed
- Connecting a GitHub App now tells you to choose "Only select repositories" when installing it.
- Security updates: mongoose, cross-spawn, ws, react-router and dompurify; Node 22.23.5 base images; the API image's kubectl is built with patched Go network and text libraries.

## v2.0.2 (2026-11-21)

Same product as v2.0.1. The release's end-to-end test retries a request when ingress-nginx closes an idle connection during a configuration reload, so the release can pass its checks and be promoted.

## v2.0.1 (2026-11-20)

### Fixed
- **Upgrading from 2.0.0 or 1.x.** `platformctl upgrade` no longer stops with a "mutable tag" error when an install runs images by tag. It now pins each image to the digest the running pods report, so the upgrade can be rolled back exactly. See [operations/upgrades.md](operations/upgrades.md).
- **Browser synthetic checks.** The runner image moves to Playwright 1.64.1 on a patched Ubuntu base, and npm is removed from the final image, to clear vulnerabilities reported against the old image.

## v2.0.0 (2026-11-19)

Cairn 2.0 is the first release under the Cairn name and the Cairn Source-Available License. It brings high availability across servers, full observability, project deletion, and the public site at [cairnpaas.dev](https://cairnpaas.dev).

### Breaking changes
- **License.** Cairn is now distributed under the Cairn Source-Available License (see `LICENSE`). Running it needs a license key; the free Personal key covers personal use (up to 3 servers per install, 2 installs), and companies may evaluate it for 60 days. Earlier releases had no license file. See [cairnpaas.dev/pricing](https://cairnpaas.dev/pricing) and the [Terms of Service](https://cairnpaas.dev/terms).
- **Install diagnostics.** Release builds of platformctl send anonymous install diagnostics after provision, upgrade and join; set `PLATFORM_DIAGNOSTICS=off` to stop them. What is sent is listed in the [Privacy Policy](https://cairnpaas.dev/privacy#diagnostics).
- **Project delete really deletes.** `DELETE /api/projects/:id` now backs up every database, removes the project's apps, namespaces, monitoring, tokens and data, and frees the name. It needs the devops role, project owner access, a recent MFA step-up and `{ "confirmName": "<project name>" }`, and returns `202` with an operation id; databases are dropped only with `deleteDatabases: true`. See [api-reference/platform-api/projects.md](api-reference/platform-api/projects.md).
- **Auth errors.** When credentials cannot be checked (for example while the database fails over), the API answers `503` with `Retry-After` instead of `401`. Clients should retry on `503` rather than sign the user out.
- **nginx images** move to the `nginx/nginx-unprivileged` repository (1.30.7); apps built from the Cairn templates pick it up on their next build.

### Also in this release
- Pre-delete database backups go to the off-site backup target when one is configured; an aborted delete returns the project within seconds.
- Failover hardening found by forced server stops on a 3-server cluster: no sign-outs during database failover, k3s no longer re-imports unchanged image archives on restart (recovery in seconds instead of minutes), stuck Helm locks are cleared before every release, HA MinIO drives are sized from the disk, joining servers wait for the API before hardening.
- Node SDK demo pins OpenTelemetry 1.x and CI checks that traces reach a collector.
- Public site: feature clips, pricing, About, Terms of Service, Privacy Policy, structured data and llms.txt facts for search and AI assistants.
- `SECURITY.md`: report vulnerabilities privately through GitHub advisories or legal@cairnpaas.dev.

The sections below list everything since v1.0.0 in detail.

### Phase 4: observability, session replay, heatmaps, status pages

#### New
- **High availability (`ha` profile):** multi-node k3s with embedded etcd, `platformctl join --role server|agent`, join token create/rotate/install, cluster firewall limited to `PLATFORM_CLUSTER_NODES`, etcd snapshots to S3 (#53); Longhorn replicated storage as the default StorageClass with S3 backups and volume alerts (#50); ingress HA with a kube-vip ARP VIP (`INGRESS_HA_MODE=vip`) or external LB/DNS failover (`external`), ingress-nginx DaemonSet with client-IP preservation, optional `API_VIP` for joins (#54). `join` prepares Longhorn prerequisites on every node and the storage skip file and ingress HA k3s fragment on servers; MongoDB replica set, Redis Sentinel (API and SDKs discover the master through Sentinel) and distributed MinIO on a `longhorn-minio` StorageClass whose replica count follows the node count (#52); PostgreSQL HA with CloudNativePG, continuous WAL archiving, daily base backups and point-in-time recovery (#51). See [operations/ha.md](operations/ha.md).
- **Session replay** (opt-in, consent-based) for the React and Angular SDKs: rrweb recording with input masking, unload delivery via `sendBeacon` / keepalive, portal player with error/navigation/network markers, audited access (`replay.view`, `replay.chunk_view`, `replay.snapshot_view`); agent tokens need the `replays:read` scope. See [guides/frontend-rum.md](guides/frontend-rum.md).
- **Heatmaps**: per-page click and scroll-depth aggregates with the newest replay snapshot of each page as the background; buffered, exact aggregation. See [guides/heatmaps.md](guides/heatmaps.md).
- **Status pages**: public `/status/<slug>` pages fed by synthetic checks, incidents and scheduled maintenance, JSON/Atom/RSS feeds, light/dark themes. See [guides/status-pages.md](guides/status-pages.md).
- **Observability views**: fleet and per-project views (RED, services, logs, traces, RUM, sessions, synthetics, infrastructure, profiles), every query forced to the project scope. See [guides/observability.md](guides/observability.md).
- **Database insights**: PostgreSQL/MongoDB/Redis exporters on the full profile and a per-project Database tab with normalised top queries and slow operations. See [operations/database-monitoring.md](operations/database-monitoring.md).
- **Dashboard** shows live data instead of placeholders.
- **GDPR delete** also removes error-tracking events, replay objects/sessions and submits Loki delete requests. See [operations/telemetry-privacy.md](operations/telemetry-privacy.md).

#### Fixed (found by full-profile VM testing)
- **ha PostgreSQL failover after a server loss:** on the 3-server power-off test, writes resumed 5m16s after the power-off with the bundled MinIO as the WAL archive, and 107 s with an external one. Two causes, both fixed: (1) the CloudNativePG operator does not reconcile, or fail over, a Cluster whose Barman Cloud plugin it cannot reach, and the plugin ran one replica, so failover waited until Kubernetes replaced a plugin pod on the failed server; the plugin now runs two spread replicas (a leader and a hot standby), and `install longhorn` and `install postgresql` spread both the operator and the plugin when all replicas share one node. (2) PostgreSQL acts on a promote request only between two WAL fetches from the archive, and a fetch from an object store that hangs (the bundled MinIO after losing quorum) waited 60 s, five times; WAL fetches now give up after 5 s and use standard retries (about 19 s at most). Measured after the fix: a new primary after 57.5 s and writes again after 61 s, with the primary, the active plugin and half of MinIO on the powered-off server. The client side was not involved: kube-proxy on every server watches its local API server, and the client node's rules followed the new endpoint within a second. Upgrading restarts each PostgreSQL instance once (the plugin sidecar's environment changes), with a switchover for the primary.
- **Offline Portainer:** the Portainer chart pulls its image on every start (`pullPolicy: Always`), so on a server without internet Portainer stayed in ImagePullBackOff although the bundle had imported the pinned image, and `provision --bundle` failed at the portainer step. It now uses `IfNotPresent`.
- **Offline bundle image names:** k3s marks the node Ready before it finishes importing the bundle's large image archive, so `provision --bundle` / `join --bundle` named the digest-pinned images too early and reported the ingress-nginx controller and admission images as "not in the bundle" (ImagePullBackOff offline). They now wait until k3s reports every staged archive imported (up to 20 minutes).
- **ha first server:** `provision` on the first server of an `ha` cluster, before the others join, no longer waits 10 minutes per datastore for members that cannot start yet (their Longhorn volumes do not fit on one node, PostgreSQL standbys need a node each). With fewer than 3 Ready nodes it waits for the first MongoDB, Redis and PostgreSQL member and says that the rest start when the remaining servers join.
- **MinIO sign-in with the internal CA:** when the domain resolves to a private address or Let's Encrypt cannot issue, MinIO could not fetch the platform's OpenID signing keys (`x509: unknown authority`), so its IAM never started and the `storage-scoped` and telemetry steps timed out. platformctl now publishes the internal CA certificate (never the key) as the ConfigMap `storage/platform-ca`, which the MinIO server and console mount through their chart values, before MinIO is installed and whenever the TLS step falls back to the internal CA; `platformctl repair` brings older installs up to date.
- **ha upgrades and kube-vip:** `platformctl upgrade` and `platformctl update` refresh the local server's kube-vip manifest to the installed release; run `sudo platformctl update` on every other server after an upgrade (on joined servers it only refreshes local files). See [operations/ha.md](operations/ha.md#upgrade).
- **Offline bundle (#12, #179):** `provision --bundle` no longer downloads Helm or apt packages: the release bundle carries the Helm binary and provision installs its prerequisites from the bundle's packages, as `join --bundle` does. The bundle also carries the release's Cairn images (API, portal, profile ingest, synthetics runner), which provision uses when `PLATFORM_IMAGE_TAG` is not set. Digest-pinned images (ingress-nginx controller and admission webhook) resolve on offline nodes, which failed with ImagePullBackOff. See [getting-started/platformctl.md](getting-started/platformctl.md#offline-bundle).
- Browser RUM was blocked by CORS on every install: the API now publishes the Faro allow-list (`monitoring/telemetry-origins`).
- Collector ingress returns 429/503 with `Retry-After` for throttling (was 500); ingress-nginx preserves real client IPs (`externalTrafficPolicy: Local`), so per-IP limits are per client again.
- Upgrades from v1.2.0: loki-stack is migrated instead of failing; schema drift after a rollback is repaired; `PLATFORM_IMAGE_TAG` is persisted; new components and changed database values are reconciled by `platformctl upgrade`; project Redis users are re-created after a Redis restart. See [operations/upgrades.md](operations/upgrades.md).
- Alerting: bounded SMTP sends and concurrent delivery (one unreachable mail server no longer stalls every channel); SMTP secrets encrypted at rest; recovery titles on resolved notifications.
- Retention that actually applies: error events, per-project logs (Loki runtime overrides), replays, heatmaps, alert deliveries and resolved incidents.
- Browser synthetic checks: every navigation hop re-validated, dedicated runner API listener, missing runner reports become failed results, project env hosts reachable with the platform CA.
- MongoDB standalone uses the `Recreate` strategy (rolling updates deadlocked on `mongod.lock`).
- Portal: responsive layout (mobile drawer, tablet), readable Observability, checkbox/disabled-button styling, Errors page restyle, all docs pages available in the in-portal docs viewer.
- Go toolchain 1.26.11 (GO-2026-6859).
- **Alerting per project (#151):** project owners and devops configure their own project's channels, escalation policies, on-call schedules, silences, availability/latency SLOs and trace/resource monitors; raw PromQL/LogQL monitors and ratio SLOs stay with platform admin/devops. See [operations/alerting.md](operations/alerting.md).
- **Synthetics against the platform's own domain (#152):** HTTP and browser checks of `DOMAIN` / `*.DOMAIN` no longer fail as private addresses; they are reached only through the ingress controller, trusting the platform CA.
- **NAT-friendly limits (#153):** per-IP ingress limits are configurable (`INGRESS_IP_RATE_LIMIT`, `INGRESS_IP_BURST`, `INGRESS_IP_CONNECTIONS`; defaults 1000 r/s, burst 2000, 2000 connections) and the heatmap ingest limits are raised, so many visitors behind one office or carrier address are not throttled.
- **Replay on Firefox (#154):** the page-hide upload is sent as a CORS simple request (`sendBeacon`, keepalive fallback), so the last chunk of short sessions is no longer lost.
- **Git branches (#155):** the project page looks up branches through the API (authenticated, cached) and skips the lookup when the project has no repository.
- **Error grouping (#156):** the same browser error is grouped into one issue across engines and builds (normalised v2 fingerprint; existing issues keep receiving events).
- **Firewall status (#157):** `platformctl` marks `harden-firewall` done after hardening instead of reporting it as in progress.

### End-to-end VM suite and release gate

- **Release gate:** every tag is now published as a GitHub pre-release. A stable `vX.Y.Z` becomes the Latest release (what `install.sh` and `releases/latest` install, and the GHCR `platformctl:latest` copy) only after the e2e VM suite passes on the `minimal` and `full` profiles. Until then stable installs keep the previous release. See [operations/e2e-ci.md](operations/e2e-ci.md).
- **e2e CI:** nightly and on every tag, a fresh Ubuntu 24.04 EC2 VM is provisioned and checked (TLS, API, SDK, per-engine DB credentials, SSO to Grafana/Argo CD/Portainer, Argo CD sync, backup + restore test, tenant isolation, security probes), then destroyed. An hourly janitor removes leftovers.
- `platformctl provision` also writes the step timings as JSON to `/var/log/platformctl/timings.json`.

### Faster `platformctl provision`

- **Parallel install:** cluster components install as a dependency graph, up to 4 at a time (`--parallel N`, `PLATFORMCTL_PARALLEL`; `--parallel 1` keeps the old serial, live-output behaviour). Each step logs to `/var/log/platformctl/<step>.log`.
- **Step timings:** provision prints a per-step timing table and saves it to `/var/log/platformctl/timings.txt`.
- **Image pre-pull:** every image the install needs is pulled in the background right after k3s starts.
- **Pinned versions:** k3s, Helm and all charts are pinned in `platformctl/internal/versions`; chart tarballs are prefetched while k3s installs. No more `helm repo update`; Bitnami charts come from OCI.
- **Docker CE is no longer installed** on the server — k3s uses its own containerd. Private GHCR pulls now use `GITHUB_TOKEN` via `/etc/rancher/k3s/registries.yaml`.
- Removed duplicate Helm upgrades (ingress-nginx, kube-prometheus-stack) and the ArgoCD reset on fresh installs.
- **Fix:** Infisical was never actually installed (dead chart repo); it is now applied from its manifest.
- New `--profile minimal|standard|full` and `--bundle <path|auto>` (offline bundle release asset).

## v1.0.0 (2026-08-18)

First git-tagged **1.0.0** Platform release (prior production tags were `v0.3.x`).

- MCP server (`platform/mcp-server`) with agent tokens (`plat_agent_*`), command guard, and human approval for destructive commands
- User + agent MCP documentation (overview, setup, tools/policy, for-agents) and homepage `curl | bash` install
- `platformctl` commands: `provision`, `install`, `status`, `seed`, `update`, `recover`, `backup`, `version`
- Safer secret rotate / recover: passwords fsynced to `/etc/platform` before `ALTER USER`; JSON Patch rollout restart for `platform-api`
- GitHub / GitLab login, profile, notifications, one-click rotate UI

The Caps-era notes below were documentation versions, not these git tags.

## Caps docs v2.0.0 (2026-07-01)

### Breaking Changes

- Rebranded all packages from `@caps/*` to `@mpratyush54/*`
- Renamed `CapsClient` → `PlatformClient` across all SDKs
- Renamed `CAPS_*` env vars to `PLATFORM_*`
- Renamed `caps_sdk/` → `platform_sdk/` in Python SDK

### Features

- OAuth2 / OpenID Connect support with RS256-signed tokens
- Custom RBAC roles with permission presets (admin, devops, tech_lead, developer, viewer)
- Preview environments with 72h auto-cleanup
- Infisical-powered secrets management with AES-256-GCM encryption
- Multi-SDK support (Node.js, Python, React, Angular)
- Grafana dashboards + Loki log aggregation
- Automated database backups to MinIO
- GitLab/GitHub webhook integration
- ClickUp task linking

### Fixed

- Angular `@` template escaping (use `&#64;` instead of `@`)
- ArgoCD subpath routing (`--rootpath=/argocd`)
- Grafana subpath redirect (`GF_SERVER_ROOT_URL` fix)
- MinIO PVC initialization ordering
- DNS IPv6 timeouts (systemd-resolved config)
- cert-manager staging/production issuer workflow

## Caps docs v1.0.0 (2026-06-01)

- Initial Caps-branded documentation snapshot (legacy; not git tag `v1.0.0`)
