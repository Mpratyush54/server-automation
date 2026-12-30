#!/usr/bin/env bash
# Copy platformctl to the e2e VM and run a non-interactive provision.
#
#   PLATFORMCTL_BIN   linux/amd64 platformctl binary to test (required)
#   E2E_PROFILE       minimal | full
#   E2E_IMAGE_TAG     platform-api / platform-portal image tag
#   E2E_STACK         PLATFORM_STACK channel or version (optional)
#   E2E_ADMIN_EMAIL   default admin@example.com (reserved domain: no ACME contact)
#   E2E_INFRA_RETRIES extra attempts after an infrastructure failure (default 1):
#                     a dropped SSH connection or a registry rate limit re-runs
#                     provision (it resumes from its saved progress); a spot
#                     interruption replaces the VM on demand and starts over.
#                     Any other failure fails at once.
#   E2E_SDK_PREBUILD  0 disables building the SDK app images in the background
#
# While the VM provisions, the SDK app images for the checks are built on the
# runner (build-sdk-images.sh); a failed build only means the checks build them.
#
# The console output contains the admin password, so it is written to the
# private work dir only; collect.sh publishes a redacted copy.
set -euo pipefail
source "$(dirname "$0")/lib.sh"

: "${PLATFORMCTL_BIN:?}" "${E2E_PROFILE:?}" "${E2E_IMAGE_TAG:?}"
email="${E2E_ADMIN_EMAIL:-admin@example.com}"
retries="${E2E_INFRA_RETRIES:-1}"
[[ "$retries" =~ ^[0-3]$ ]] || die "E2E_INFRA_RETRIES must be 0-3"
HERE="$(cd "$(dirname "$0")" && pwd)"

sdk_build=""
start_sdk_build() {
  [[ "${E2E_SDK_PREBUILD:-1}" == 1 ]] && command -v docker >/dev/null 2>&1 || return 0
  bash "$HERE/build-sdk-images.sh" > "$E2E_WORK/sdk-images-build.log" 2>&1 &
  sdk_build=$!
}
finish_sdk_build() { # wait on success, stop it on failure (the job is ending)
  [[ -n "$sdk_build" ]] || return 0
  if [[ "$1" == wait ]]; then
    if wait "$sdk_build"; then log "SDK app images ready for the checks"; else log "SDK app image prebuild failed; the checks build them"; fi
  else
    kill "$sdk_build" 2>/dev/null || true
  fi
  sdk_build=""
}

# install_and_configure: copy platformctl and the settings to the current VM.
install_and_configure() {
  local domain
  domain="$(state_get DOMAIN)"
  [[ -n "$domain" ]] || die "no VM recorded; run aws-vm.sh launch first"
  for v in "$E2E_PROFILE" "$E2E_IMAGE_TAG" "${E2E_STACK:-}" "$email" "$domain"; do
    [[ "$v" =~ ^[A-Za-z0-9@._-]*$ ]] || die "unsafe provision parameter"
  done
  with_ssh_retry 3 vm_scp "$PLATFORMCTL_BIN" /tmp/platformctl
  with_ssh_retry 3 vm_ssh 'sudo install -m 0755 /tmp/platformctl /usr/local/bin/platformctl && rm -f /tmp/platformctl && platformctl version' \
    | sed -n '1p' | sed 's/^/[e2e] platformctl: /'
  # Settings travel over SSH stdin into a root-only file, never on a command line.
  {
    echo "DOMAIN=$domain"
    echo "ADMIN_EMAIL=$email"
    echo "ADMIN_PASSWORD=$(admin_password)"
    echo "PLATFORM_IMAGE_TAG=$E2E_IMAGE_TAG"
    echo "PLATFORM_PROFILE=$E2E_PROFILE"
    if [[ -n "${E2E_STACK:-}" ]]; then echo "PLATFORM_STACK=$E2E_STACK"; fi
    echo "NON_INTERACTIVE=true"
  } | vm_ssh 'sudo sh -c "umask 077; cat > /root/platform-e2e.env"'
}

install_and_configure
start_sdk_build
trap 'finish_sdk_build stop' EXIT

log "provisioning profile=$E2E_PROFILE images=$E2E_IMAGE_TAG stack=${E2E_STACK:-default}"
start=$(date +%s)
: > "$E2E_WORK/provision-console.log"
attempt=0
while :; do
  rc=0
  # The CI VM has no off-site backup target, and --auto refuses a fresh install
  # without one (#186). Releases that predate that rule lack the flag, so only
  # pass it when this platformctl knows it (upgrade jobs provision older ones).
  vm_ssh 'sudo bash -c '\''set -a; . /root/platform-e2e.env; set +a; extra=; platformctl provision --help 2>&1 | grep -q -- --local-backups && extra=--local-backups; exec platformctl provision --auto --profile "$PLATFORM_PROFILE" $extra'\''' \
    > "$E2E_WORK/provision-attempt.log" 2>&1 || rc=$?
  cat "$E2E_WORK/provision-attempt.log" >> "$E2E_WORK/provision-console.log"
  [[ $rc -ne 0 ]] || break
  ((attempt < retries)) || break
  vm_state=""
  if [[ $rc -eq 255 && -n "${AWS_REGION:-}" ]]; then vm_state="$(bash "$HERE/aws-vm.sh" state 2>/dev/null || true)"; fi
  [[ "$vm_state" != unknown ]] || vm_state=""
  kind="$(infra_failure "$rc" "$E2E_WORK/provision-attempt.log" "$vm_state")" || break
  attempt=$((attempt + 1))
  echo "[e2e] ===== infrastructure failure ($kind), attempt $((attempt + 1)) =====" >> "$E2E_WORK/provision-console.log"
  phase "provision-retry-$kind" retried $(( $(date +%s) - start ))
  echo "::warning title=e2e infrastructure retry::provision hit a $kind failure; retrying once (attempt $((attempt + 1)))"
  case "$kind" in
    spot-reclaim)
      log "the VM is gone ($vm_state); replacing it on demand and provisioning from scratch"
      bash "$HERE/aws-vm.sh" relaunch
      install_and_configure ;;
    ssh)
      log "SSH connection dropped during provision; waiting for the VM, then resuming"
      wait_ssh 36 || die "the VM did not answer over SSH again"
      # If the first run survived the dropped session, let it finish (it holds
      # the provision lock); the next run then skips the completed steps.
      vm_ssh 'while pgrep -f "[p]latformctl provision" >/dev/null; do sleep 5; done' || true ;;
    rate-limit)
      log "a registry rate-limited image pulls; resuming provision in 60s"
      sleep 60 ;;
  esac
done
secs=$(( $(date +%s) - start ))
status=ok
[[ $rc -eq 0 ]] || status=failed
phase provision "$status" "$secs"

vm_ssh 'cat /var/log/platformctl/timings.json' > "$E2E_ARTIFACTS/timings.json" 2>/dev/null || rm -f "$E2E_ARTIFACTS/timings.json"
vm_ssh 'cat /var/log/platformctl/timings.txt' > "$E2E_ARTIFACTS/timings.txt" 2>/dev/null || rm -f "$E2E_ARTIFACTS/timings.txt"
if [[ -s "$E2E_ARTIFACTS/timings.txt" ]]; then cat "$E2E_ARTIFACTS/timings.txt"; fi

if [[ $rc -ne 0 ]]; then
  finish_sdk_build stop
  log "provision FAILED after ${secs}s (exit $rc); last lines (redacted):"
  python3 "$(dirname "$0")/redact.py" --secret-file "$E2E_WORK/admin-password" --stdout "$E2E_WORK/provision-console.log" | tail -n 40
  exit 1
fi
log "provision ok in ${secs}s"
finish_sdk_build wait
trap - EXIT
