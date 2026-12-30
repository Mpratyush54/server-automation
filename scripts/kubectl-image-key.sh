#!/usr/bin/env bash
# Print the tag of the prebuilt kubectl image for platform/api/Dockerfile:
# <KUBECTL_VERSION>-<first 12 hex of the sha256 of the kubectl-source stage>.
# kubectl-image.yml publishes ghcr.io/<owner>/platform-kubectl:<tag> and
# docker-build.yml looks the same tag up, so a change anywhere in that stage
# (kubectl version, Go x/ pins, Go toolchain image, build flags) selects a new
# image, and the API build falls back to building from source until it exists.
#
# Usage: scripts/kubectl-image-key.sh [Dockerfile]   (default platform/api/Dockerfile)
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
file="${1:-$ROOT/platform/api/Dockerfile}"
[[ -f "$file" ]] || { echo "kubectl-image-key: $file not found" >&2; exit 1; }
stage="$(tr -d '\r' < "$file" | awk '/^FROM .* AS kubectl-source$/ {on = 1} on && /^FROM / && !/ AS kubectl-source$/ {exit} on {print}')"
[[ -n "$stage" ]] || { echo "kubectl-image-key: no kubectl-source stage in $file" >&2; exit 1; }
version="$(sed -n 's/^ARG KUBECTL_VERSION=\(v[0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)[[:space:]]*$/\1/p' <<<"$stage")"
[[ -n "$version" ]] || { echo "kubectl-image-key: kubectl-source does not pin ARG KUBECTL_VERSION=vX.Y.Z" >&2; exit 1; }
printf '%s-%s\n' "$version" "$(printf '%s\n' "$stage" | sha256sum | cut -c1-12)"
