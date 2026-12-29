#!/usr/bin/env bash
# Cache of the offline bundle's third-party image tarball, stored on GHCR as an
# OCI artifact (oras). build-bundle.sh pulls about 60 pinned images from public
# registries; their rate limits (ECR Public "toomanyrequests: Data limit
# exceeded", Docker Hub) failed release runs. The images only change when
# platformctl/internal/images/images.txt changes, so the compressed tarball is
# reused across releases and public registries are hit only on a cache miss.
#
#   bundle-image-cache.sh key <arch>            print the cache tag for <arch>
#   bundle-image-cache.sh restore <arch> <dir>  pull the cached files into <dir>;
#                                               prints hit=true|false (also to $GITHUB_OUTPUT)
#   bundle-image-cache.sh save <arch> <dir>     push the files build-bundle.sh exported to <dir>
#
# The key hashes everything that changes the tarball's contents: the image list
# (comments and order ignored, as build-bundle.sh reads it), the architecture,
# the zstd level, the number of image groups and ALLOW_MISSING_ARCH. A cached
# entry is used only when its SHA256SUMS verifies; otherwise it is a miss.
#
# Environment:
#   BUNDLE_IMAGE_CACHE   repository of the cache, e.g. ghcr.io/owner/platform-bundle-image-cache
#                        (restore/save; empty: restore is always a miss, save does nothing)
#   IMAGES_TXT, ZSTD_LEVEL, IMAGE_GROUPS, ALLOW_MISSING_ARCH   as for build-bundle.sh
#   COSIGN_IDENTITY_REGEXP, COSIGN_OIDC_ISSUER
#                        restore: verify the entry's keyless signature with cosign
#                        save: sign the pushed entry with cosign (keyless)
set -euo pipefail

die() { echo "bundle-image-cache: error: $*" >&2; exit 1; }
log() { echo "bundle-image-cache: $*" >&2; }

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGES_TXT="${IMAGES_TXT:-$ROOT/platformctl/internal/images/images.txt}"
# Must match build-bundle.sh's defaults.
ZSTD_LEVEL="${ZSTD_LEVEL:-4}"
IMAGE_GROUPS="${IMAGE_GROUPS:-1}"
# Bump when the layout of the cached files changes.
CACHE_FORMAT=1

cache_key() { # cache_key ARCH -> <arch>-<24 hex>
  local arch="$1" sum
  [[ -f "$IMAGES_TXT" ]] || die "image list not found: $IMAGES_TXT"
  sum="$({
    echo "format=$CACHE_FORMAT"
    echo "arch=$arch"
    echo "zstd=$ZSTD_LEVEL"
    echo "groups=$IMAGE_GROUPS"
    echo "allow-missing-arch=${ALLOW_MISSING_ARCH:-0}"
    sed -e 's/#.*$//' -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' "$IMAGES_TXT" | grep -v '^$' | LC_ALL=C sort -u
  } | sha256sum | cut -c1-24)"
  printf '%s-%s\n' "$arch" "$sum"
}

output() { # output KEY=VALUE: step output and stdout
  echo "$1"
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then echo "$1" >> "$GITHUB_OUTPUT"; fi
}

check_arch() {
  case "$1" in amd64|arm64) ;; *) die "unsupported arch '$1' (want amd64 or arm64)" ;; esac
}

cmd_restore() {
  local arch="$1" dir="$2" tag ref digest
  check_arch "$arch"
  tag="$(cache_key "$arch")"
  rm -rf "$dir"; mkdir -p "$dir"
  if [[ -z "${BUNDLE_IMAGE_CACHE:-}" ]]; then
    log "BUNDLE_IMAGE_CACHE not set; not using a cache"
    output hit=false; return 0
  fi
  ref="$BUNDLE_IMAGE_CACHE:$tag"
  if ! digest="$(oras resolve "$ref" 2>/dev/null)" || [[ ! "$digest" =~ ^sha256:[a-f0-9]{64}$ ]]; then
    log "miss: $ref"
    output hit=false; return 0
  fi
  if [[ -n "${COSIGN_IDENTITY_REGEXP:-}" ]]; then
    if ! cosign verify --certificate-identity-regexp "$COSIGN_IDENTITY_REGEXP" \
        --certificate-oidc-issuer "${COSIGN_OIDC_ISSUER:-https://token.actions.githubusercontent.com}" \
        "$BUNDLE_IMAGE_CACHE@$digest" >/dev/null; then
      log "WARN: $ref@$digest has no valid signature; ignoring it"
      output hit=false; return 0
    fi
  fi
  log "pulling $ref@$digest"
  if ! oras pull "$BUNDLE_IMAGE_CACHE@$digest" -o "$dir" >&2; then
    log "WARN: pull of $ref failed; treating as a miss"
    rm -rf "$dir"; mkdir -p "$dir"
    output hit=false; return 0
  fi
  if [[ ! -s "$dir/SHA256SUMS" || ! -s "$dir/images.list" ]] || ! (cd "$dir" && sha256sum --quiet -c SHA256SUMS >&2); then
    log "WARN: $ref is incomplete or fails its checksums; treating as a miss"
    rm -rf "$dir"; mkdir -p "$dir"
    output hit=false; return 0
  fi
  log "hit: $ref ($(wc -l < "$dir/images.list") images)"
  output hit=true
}

cmd_save() {
  local arch="$1" dir="$2" tag ref digest files=()
  check_arch "$arch"
  if [[ -z "${BUNDLE_IMAGE_CACHE:-}" ]]; then log "BUNDLE_IMAGE_CACHE not set; nothing saved"; return 0; fi
  [[ -s "$dir/images.list" ]] || die "$dir/images.list is missing (run build-bundle.sh with IMAGES_EXPORT_DIR)"
  tag="$(cache_key "$arch")"
  ref="$BUNDLE_IMAGE_CACHE:$tag"
  mapfile -t files < <(cd "$dir" && find . -maxdepth 1 -type f -name 'platform-images-*.tar.zst' | sed 's#^\./##' | LC_ALL=C sort)
  [[ ${#files[@]} -gt 0 ]] || die "no image tarballs in $dir"
  files=(images.list "${files[@]}")
  (cd "$dir" && sha256sum "${files[@]}" > SHA256SUMS)
  files+=(SHA256SUMS)
  log "pushing $ref (${files[*]})"
  (cd "$dir" && oras push "$ref" --artifact-type application/vnd.platform.bundle-images.v1 "${files[@]}" >&2)
  digest="$(oras resolve "$ref")"
  [[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]] || die "could not resolve $ref after pushing"
  if [[ -n "${COSIGN_IDENTITY_REGEXP:-}" ]]; then
    cosign sign --yes "$BUNDLE_IMAGE_CACHE@$digest" >&2
  fi
  log "saved $ref@$digest"
}

case "${1:-}" in
  key) [[ $# -eq 2 ]] || die "usage: $0 key <arch>"; check_arch "$2"; cache_key "$2" ;;
  restore) [[ $# -eq 3 ]] || die "usage: $0 restore <arch> <dir>"; cmd_restore "$2" "$3" ;;
  save) [[ $# -eq 3 ]] || die "usage: $0 save <arch> <dir>"; cmd_save "$2" "$3" ;;
  *) echo "usage: $0 key|restore|save <arch> [dir]" >&2; exit 2 ;;
esac
