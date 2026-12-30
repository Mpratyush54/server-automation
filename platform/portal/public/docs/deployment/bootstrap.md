# Bootstrap Deployment Walkthrough

Tool: `platformctl provision`  
Target: Ubuntu 22.04+ with k3s  
Images: `ghcr.io/mpratyush54/platform-api` + `platform-portal` (built on GitHub Actions)

## Overview

```bash
curl -fsSL https://get.cairnpaas.dev | bash
sudo platformctl provision
```

Idempotent via `/etc/platform/.bootstrap_state`. No git clone and no on-server image build.

Full command list: [platformctl CLI](../getting-started/platformctl.md).


## High-level phases

1. Apt prerequisites  
2. k3s (`--disable traefik`, `resolv-conf` pods can reach) + CoreDNS patch + pod DNS check. Docker is not installed; k3s uses its own containerd.  
3. Helm repos  
4. Namespaces  
5. ingress-nginx, cert-manager  
6. Postgres / Mongo / Redis (`databases`)  
7. MinIO (`storage`)  
8. oauth2-proxy; ArgoCD, monitoring and Portainer when the profile includes them  
9. Pull GHCR images → deploy Cairn API + Portal  
10. Check the admin login (`platformctl seed`; the API creates the admin from `ADMIN_EMAIL` / `ADMIN_PASSWORD`, saved in `/etc/platform/.env`). If the check fails, provision still finishes and says the password could not be verified.

## Resume after failure

```bash
sudo platformctl provision --auto
# or clear one step:
sudo sed -i '/^platform=/d' /etc/platform/.bootstrap_state
sudo platformctl install platform
```

## Image updates

See [rebuild-and-deploy.md](./rebuild-and-deploy.md) — retag/pull from GHCR; do not `docker build` on the server.
