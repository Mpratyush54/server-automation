# FAQ

Answers to common questions about Cairn: what it is, what it costs, the license, server needs, where your data lives, and how to install it.

## About Cairn

**Q: What is Cairn?**

Cairn is a self-hosted PaaS: a Heroku- or Vercel-style platform that runs on your
own Ubuntu servers. It turns one server, or a small cluster, into a place to deploy
apps from Git, run PostgreSQL, MongoDB and Redis, keep off-site backups, and watch
logs, metrics, traces and alerts. It is built on k3s (Kubernetes). See
[What Cairn is](index.md).

---

**Q: How much does Cairn cost?**

The Personal plan is free for personal use: homelabs, learning, side projects and
personal websites. It includes every feature, with up to 3 servers per install and
up to 2 installs. Companies can evaluate Cairn for 60 days.

Enterprise is for companies and organisations, and for anyone offering Cairn to
others. It costs from $9 per server per month, billed annually, with volume
pricing by quote. See [cairnpaas.dev/pricing](https://cairnpaas.dev/pricing).

---

**Q: Is Cairn open source?**

No. Cairn is source-available: the source is on
[GitHub](https://github.com/Mpratyush54/server-automation) under the Cairn
Source-Available License, and running it needs a license key. The Personal key is
free. See the [Terms of Service](https://cairnpaas.dev/terms).

---

**Q: What server do I need?**

One server running Ubuntu 22.04 or later with `sudo` access, at least 4 GB of
memory and 40 GB of free disk (8 GB and 80 GB are better for real use), ports 80
and 443 open, and a domain that points at it. No domain yet? Use
`<server-ip>.sslip.io`. See [Install](getting-started/installation.md#before-you-start).

To keep running when a server fails, you need three servers (or five). See
[Run Cairn on several servers](operations/ha.md).

---

**Q: Where does my data live?**

On your own servers. Cairn does not host your apps or receive their data. Backups
go to an S3-compatible bucket you choose (AWS S3, Cloudflare R2, Backblaze B2, or
MinIO on another machine). See [Backups and restore](operations/backups.md).

---

**Q: How does Cairn compare with Coolify, Dokploy, CapRover, Dokku, Heroku or Render?**

See the comparison table on the [home page](https://cairnpaas.dev/#compare-title).

---

**Q: What support do I get?**

On the Personal plan: these docs and
[GitHub issues](https://github.com/Mpratyush54/server-automation/issues).
Enterprise includes support; the details are set in your quote. To ask for one,
use the form on [cairnpaas.dev/pricing](https://cairnpaas.dev/pricing) or email
sales@cairnpaas.dev.

---

**Q: How do I install it?**

Run these two commands on the server:

```bash
curl -fsSL https://get.cairnpaas.dev | bash
sudo platformctl provision
```

The first downloads `platformctl`, the Cairn installer, and checks it against the
release checksums. The second asks a few questions and sets up the whole platform.
See [Install](getting-started/installation.md).

---

**Q: How do I sign in the first time?**

Use the admin email and password you gave `platformctl provision`. If you pressed
Enter at the password question, a password was generated for you. The installer
prints the portal address, the email and the password when it finishes (the
password only on an interactive terminal). The password is also saved on the server
in `/etc/platform/.env` as `ADMIN_PASSWORD`, which only root can read:

```bash
sudo grep ^ADMIN_PASSWORD= /etc/platform/.env
```

See [Install: Sign in](getting-started/installation.md#sign-in).

---

**Q: Can an AI assistant work with my server?**

Yes. Cairn has a built-in MCP server that gives AI assistants such as Claude,
ChatGPT, Cursor or VS Code scoped access, with risky commands held until a person
approves them. See [Connect an AI assistant](mcp/setup.md).

## Running Cairn

**Q: Can I use Cairn with my existing Kubernetes cluster?**

Yes. Run the bootstrap with `SKIP_K8S=true` — it will use your existing `kubectl`
context instead of installing k3s.

---

**Q: How does authentication work?**

Users sign in with an email or username and a password, then a two-factor code if
two-factor is on for their account (admins can require it for everyone). In production you can add OIDC/SSO from Settings →
Authentication, and Cairn ships oauth2-proxy on-cluster so services that
don't ship SSO in their OSS build (Portainer, MinIO) can still sit
behind the same single sign-on.

---

**Q: What's the difference between preset roles and custom roles?**

Preset roles (`admin`, `devops`, `tech_lead`, `developer`, `viewer`) have fixed
permission sets. Custom roles let you pick individual permissions. When a user has
both, the effective permissions are the union of the preset role and the custom
role.

---

**Q: What databases does Cairn use?**

PostgreSQL (primary — projects, users, permissions, secrets metadata), MongoDB
(logs, metrics, deployment events, audit trail), Redis (sessions and cache). The
API provisions all three on-demand for user projects.

---

**Q: Where are secrets stored? Do I need an external secret manager?**

No external secret manager is needed. Secrets are stored in the platform's built-in
encrypted secrets store (AES-256-GCM with versioning, rollback and audit trail).
Manage them from the Secrets page in the portal or through the secrets API.

---

**Q: How are secrets encrypted?**

AES-256-GCM with a random IV per secret. The master key is the `SECRETS_ENCRYPTION_KEY`
env var (32 bytes hex — generate with `openssl rand -hex 32`). See
[architecture/secrets-architecture.md](architecture/secrets-architecture.md).

---

**Q: How long do preview environments last?**

72 hours by default. The `PreviewDecayScheduler` runs every hour and terminates
expired previews. Preview URLs follow the format
`https://{project-slug}-{sanitized-branch}.preview.{DOMAIN}`.

---

**Q: Can I use my own SMTP server?**

Yes — pick "Custom SMTP" during bootstrap or configure `SMTP_HOST`, `SMTP_USER`,
`SMTP_PASS` in the environment. AWS SES, SendGrid and Mailgun are also first-class
options and get their own prompts.

---

**Q: What file storage options are available?**

Bundled MinIO (installed by the bootstrap) or any S3-compatible provider (real
AWS S3, Cloudflare R2, Backblaze B2). Configure via the bootstrap's Backup Storage
prompt or via the `EXT_S3_*` env vars.

---

**Q: Something in the bootstrap failed halfway. Do I have to start over?**

No — the script is idempotent. Just re-run `sudo ./bootstrap.sh` and it resumes
from the failed phase. Completion state lives in `/etc/platform/.bootstrap_state`.

---

**Q: Where do I find generated credentials after a server install?**

`/etc/platform/.env` (mode 600, root only). Back it up immediately — losing it
means losing access to Postgres, Mongo, Redis, MinIO, ArgoCD, Grafana and
Portainer's local admin.

## For contributors

These answers are for working on Cairn's own code on your machine. See the
[Contribution Guide](contribution-guide.md).

**Q: Do I need Kubernetes to develop Cairn locally?**

No — just Postgres, Mongo and Redis (Docker Compose is fine). For production, k3s
(or any Kubernetes cluster) is required. The installer sets up k3s automatically.

---

**Q: What is the admin sign-in in local development?**

The `ADMIN_EMAIL` and `ADMIN_PASSWORD` in `platform/api/.env`, for example
`admin@example.com`. See
[Run Cairn on your laptop](getting-started/installation.md#run-cairn-on-your-laptop).

---

**Q: How do I reset the database in local dev?**

```sql
DROP DATABASE platform;
CREATE DATABASE platform OWNER platform;
```

Then restart the API — it auto-syncs schema and re-seeds the admin user.

---

**Q: I can't sign in with the admin email and password from the install. What do I do?**

The API creates the admin from `ADMIN_EMAIL` and `ADMIN_PASSWORD` in
`/etc/platform/.env` when it starts. Check the login on the server:

```bash
sudo platformctl seed
```

If it fails, reset the admin password to `ADMIN_PASSWORD` from `/etc/platform/.env`:

```bash
sudo platformctl recover
```
