# syntax=docker/dockerfile:1
# Node 22 LTS, pinned in every FROM (literal tags so Dependabot can bump them).

# kubectl comes from one of two stages (see "kubectl" below):
#   KUBECTL_SOURCE=source    build it from source here (default)
#   KUBECTL_SOURCE=prebuilt  copy it from KUBECTL_IMAGE, the kubectl-dist target
#                            of this file published by kubectl-image.yml, pinned
#                            by digest (docker-build.yml passes both when the
#                            repository variable API_KUBECTL_PREBUILT is true)
ARG KUBECTL_SOURCE=source
ARG KUBECTL_IMAGE=scratch

# ── build: full dependency tree (incl. devDependencies) + tsc ───────────────
# Runs on the native builder arch: it only emits JS. npm can crash under QEMU
# ("Illegal instruction", exit 132), as the portal build did.
FROM --platform=$BUILDPLATFORM node:22.24.0-alpine3.24 AS build
WORKDIR /app
COPY package*.json ./
# Reproducible install when a lockfile is committed; fall back until it is.
RUN if [ -f package-lock.json ]; then \
      npm ci --no-audit --no-fund; \
    else \
      echo "WARN: no package-lock.json, falling back to npm install" >&2; \
      npm install --no-audit --no-fund; \
    fi
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ── deps: production dependencies only ──────────────────────────────────────
# Also native: production dependencies are pure JS (no install scripts or
# native addons), and --os/--cpu/--libc select packages for the target image.
FROM --platform=$BUILDPLATFORM node:22.24.0-alpine3.24 AS deps
ARG TARGETARCH
WORKDIR /app
COPY package*.json ./
RUN case "${TARGETARCH:-amd64}" in amd64) cpu=x64 ;; *) cpu="${TARGETARCH}" ;; esac \
    && target="--os=linux --cpu=${cpu} --libc=musl" \
    && if [ -f package-lock.json ]; then \
      npm ci --omit=dev --no-audit --no-fund ${target}; \
    else \
      echo "WARN: no package-lock.json, falling back to npm install" >&2; \
      npm install --omit=dev --no-audit --no-fund ${target}; \
    fi \
    && npm cache clean --force

# ── kubectl: pinned client for agent/MCP commands, built from source ────────
# platform_run_command shells out to kubectl (argv only, guarded by
# command-guard.ts). The version tracks the k3s minor the installer pins
# (platformctl/internal/versions K3sVersion; a Go test keeps them in step).
#
# Built from the published k8s.io/kubectl module (same main as upstream
# cmd/kubectl) instead of downloading the release binary, so Go dependencies
# with security fixes can be raised before the next Kubernetes patch release
# picks them up (v1.37.3 still ships golang.org/x/net v0.57.0 and
# golang.org/x/text v0.40.0). Module checksums are verified against
# sum.golang.org. When a kubectl release already carries fixed versions, the
# GO_X_* pins are no-ops (go get never downgrades below kubectl's own needs).
# Cross-compiled on the build platform: no emulation for arm64.
FROM --platform=$BUILDPLATFORM golang:1.26.12 AS kubectl-source
ARG TARGETARCH
ARG KUBECTL_VERSION=v1.37.3
ARG GO_X_NET_VERSION=v0.64.0
ARG GO_X_TEXT_VERSION=v0.44.0
ENV CGO_ENABLED=0 GOTOOLCHAIN=local
WORKDIR /src
COPY <<'EOF' main.go
// Same entry point as kubernetes/cmd/kubectl/kubectl.go.
package main

import (
	"os"

	"k8s.io/component-base/cli"
	"k8s.io/component-base/logs"
	"k8s.io/kubectl/pkg/cmd"
	"k8s.io/kubectl/pkg/cmd/util"

	// Import to initialize client auth plugins.
	_ "k8s.io/client-go/plugin/pkg/client/auth"
)

func main() {
	logs.GlogSetter(cmd.GetLogVerbosity(os.Args)) // nolint:errcheck
	command := cmd.NewDefaultKubectlCommand()
	if err := cli.RunNoErrOutput(command); err != nil {
		util.CheckErr(err)
	}
}
EOF
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    set -eu; \
    staging="v0.${KUBECTL_VERSION#v1.}"; \
    minor="${KUBECTL_VERSION#v1.}"; minor="${minor%%.*}"; \
    go mod init platform.local/kubectl; \
    go get "k8s.io/kubectl@${staging}" "k8s.io/client-go@${staging}" \
           "k8s.io/component-base@${staging}" \
           "golang.org/x/net@${GO_X_NET_VERSION}" "golang.org/x/text@${GO_X_TEXT_VERSION}"; \
    go mod tidy; \
    for m in "k8s.io/kubectl ${staging}" "golang.org/x/net ${GO_X_NET_VERSION}" "golang.org/x/text ${GO_X_TEXT_VERSION}"; do \
      got="$(go list -m ${m%% *})"; \
      [ "$got" = "$m" ] || { echo "expected $m, resolved $got" >&2; exit 1; }; \
    done; \
    ld="-s -w"; \
    for p in k8s.io/client-go/pkg/version k8s.io/component-base/version; do \
      ld="$ld -X $p.gitVersion=${KUBECTL_VERSION} -X $p.gitMajor=1 -X $p.gitMinor=${minor} -X $p.gitTreeState=clean"; \
    done; \
    GOOS=linux GOARCH="${TARGETARCH:-amd64}" go build -trimpath -ldflags "$ld" -o /out/kubectl .; \
    if [ "${TARGETARCH:-amd64}" = "$(go env GOHOSTARCH)" ]; then /out/kubectl version --client; fi

# kubectl-dist: only the binary, published as ghcr.io/<owner>/platform-kubectl
# by kubectl-image.yml (tag: scripts/kubectl-image-key.sh, which hashes the
# kubectl-source stage above, so any change to it needs a new image).
FROM scratch AS kubectl-dist
COPY --from=kubectl-source /out/kubectl /out/kubectl

FROM ${KUBECTL_IMAGE} AS kubectl-prebuilt

# The stage the runtime copies kubectl from; BuildKit skips the other one.
FROM kubectl-${KUBECTL_SOURCE} AS kubectl

# ── runtime: non-root, compiled output + prod deps only ─────────────────────
FROM node:22.24.0-alpine3.24 AS runtime
ENV NODE_ENV=production
# Apply Alpine security fixes released after the base image was built, and
# drop npm/npx/corepack: the runtime only runs `node` (server and migrate
# Job), and npm's bundled dependencies were the image's only HIGH findings.
# postgresql18-client: pg_dump/pg_restore for database backups, restores and the
# backups taken before a project is deleted (lib/database-service.ts spawns
# them). Its major must be >= the server's (CNPGPostgresImage, 18.x; a unit
# test keeps them in step); newer clients also dump older servers.
RUN apk upgrade --no-cache \
  && apk add --no-cache postgresql18-client \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
            /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
COPY --from=kubectl /out/kubectl /usr/local/bin/kubectl
WORKDIR /app
# Application files stay root-owned, i.e. read-only for the app user.
COPY package.json ./
COPY --from=deps /app/node_modules ./node_modules
# source-map 0.6.1 is already pinned in the immutable lockfile (dev tree).
# Preserve it in production for error symbolication without changing the lockfile.
COPY --from=build /app/node_modules/source-map ./node_modules/source-map
COPY --from=build /app/dist ./dist
# Served by GET /api/openapi.json (read relative to dist/routes).
COPY openapi.yaml openapi.json ./
# Scratch dirs the API writes under process.cwd() (storage, uploads, tmp).
RUN mkdir -p storage uploads tmp && chown node:node storage uploads tmp
# UID/GID of the image's built-in "node" user. Numeric so Kubernetes
# runAsNonRoot can verify it.
USER 1000:1000
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT:-3000}/api/health" || exit 1
# Run node directly (not via npm) so SIGTERM reaches the server process.
CMD ["node", "dist/server.js"]
