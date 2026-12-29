# Platform — Server Bootstrap

Go from a **fresh Ubuntu 22.04+ server** to a running Platform stack using pre-built
images from GitHub Actions. **Do not clone this repo on the server** and do not run
`npm install` / `docker build` there.

---

## Quick Start

```bash
curl -fsSL https://get.cairnpaas.dev | bash
sudo platformctl provision
```

`platformctl` is interactive and resumable (`/etc/platform/.bootstrap_state`).
Re-run the same command after a failure to continue.

Non-interactive. A fresh install needs an off-site backup target or an explicit
`--local-backups` (backups stay on this server only; not recommended):

```bash
sudo DOMAIN=platform.example.com ADMIN_EMAIL=ops@example.com platformctl provision --auto --local-backups
```

To send backups to an S3-compatible bucket instead, pass the target in the environment:

```bash
sudo DOMAIN=platform.example.com ADMIN_EMAIL=ops@example.com \
  BACKUP_S3_BUCKET=my-cairn-backups BACKUP_S3_ACCESS_KEY=... BACKUP_S3_SECRET_KEY=... \
  platformctl provision --auto
```

`BACKUP_S3_ENDPOINT` (empty = AWS S3), `BACKUP_S3_REGION` and `BACKUP_S3_PREFIX` are optional.
See [Install without questions](../docs/getting-started/installation.md#install-without-questions).

| Env var | Default | Purpose |
|---|---|---|
| `PLATFORM_IMAGE_REGISTRY` | `ghcr.io/mpratyush54` | Image registry prefix |
| `PLATFORM_IMAGE_TAG` | release version or `latest` | API + portal tag |
| `SKIP_K8S` | `false` | Skip k3s install |
| `SKIP_PREFLIGHT` | `false` | Skip RAM/disk/port checks |

---

## What gets installed

k3s, ingress-nginx, cert-manager, Postgres/Mongo/Redis, MinIO, the Platform API +
Portal, and, depending on the profile, ArgoCD, monitoring and Portainer. Images for
API/Portal are **pulled** from GHCR — they are built by `.github/workflows/docker-build.yml`.

---

## `bootstrap.sh`

`bootstrap.sh` is a thin wrapper that installs `platformctl` and runs `provision`.

---

## Windows

`bootstrap.ps1` still launches Ubuntu under WSL2; inside WSL use `platformctl` as above.

For **local development on Windows**, use `docker compose` at the repo root — see
[Installation](../docs/getting-started/installation.md).

---

## After provision

1. Point DNS (or use `YOUR_IP.sslip.io`)
2. Open `https://YOUR_DOMAIN` (login page — no landing/docs on the server portal)
3. Sign in with your `ADMIN_EMAIL` and the `ADMIN_PASSWORD` from `/etc/platform/.env`
4. Back up `/etc/platform/.env` (mode 600)
5. Docs / marketing: https://cairnpaas.dev only

---

## Required specs

| | Minimum (checked by provision) | Recommended |
|---|---|---|
| CPU | not checked | 4 cores |
| RAM | 4 GB | 8 GB |
| Disk | 40 GB free | 80 GB SSD |
| OS | Ubuntu 22.04+ | Ubuntu 22.04/24.04 |
| Ports | 80, 443 open; 6443 free | same |
