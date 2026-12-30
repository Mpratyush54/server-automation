# shellcheck shell=bash
# Shared helpers for the e2e scripts (sourced, not executed).
#
# E2E_WORK is a private directory (keys, kubeconfig, admin password, raw logs).
# It is never uploaded. E2E_ARTIFACTS holds only redacted files and is uploaded
# as the workflow artifact.

: "${E2E_WORK:?E2E_WORK must point to a private work directory}"
E2E_ARTIFACTS="${E2E_ARTIFACTS:-$E2E_WORK/artifacts}"
E2E_STATE="$E2E_WORK/state.env"
# shellcheck disable=SC2034 # used by the scripts that source this file
E2E_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
E2E_HOST_ALIAS="platform-e2e-vm"
mkdir -p "$E2E_WORK" "$E2E_ARTIFACTS"
export E2E_WORK E2E_ARTIFACTS
chmod 700 "$E2E_WORK"

log() { printf '[e2e] %s\n' "$*"; }
die() { printf '[e2e] ERROR: %s\n' "$*" >&2; exit 1; }

# state_set KEY VALUE: remember a value across steps (values are plain tokens).
state_set() {
  [[ "$1" =~ ^[A-Z_][A-Z0-9_]*$ ]] || die "bad state key: $1"
  [[ "$2" =~ ^[A-Za-z0-9._:/@-]*$ ]] || die "refusing unsafe value for $1"
  touch "$E2E_STATE"
  grep -v "^$1=" "$E2E_STATE" > "$E2E_STATE.tmp" || true
  printf '%s=%s\n' "$1" "$2" >> "$E2E_STATE.tmp"
  mv "$E2E_STATE.tmp" "$E2E_STATE"
}

# state_get KEY: print a remembered value (empty if unset).
state_get() {
  [[ -f "$E2E_STATE" ]] || return 0
  sed -n "s/^$1=//p" "$E2E_STATE" | tail -n 1
}

# phase NAME STATUS SECONDS: record a workflow phase for the job summary.
phase() {
  printf '{"phase":"%s","status":"%s","seconds":%s}\n' "$1" "$2" "$3" >> "$E2E_ARTIFACTS/phases.jsonl"
}

ssh_opts() {
  printf '%s\n' -i "$E2E_WORK/id_ed25519" -o BatchMode=yes -o IdentitiesOnly=yes \
    -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$E2E_WORK/known_hosts" \
    -o HostKeyAlias="$E2E_HOST_ALIAS" -o ConnectTimeout=15 -o ServerAliveInterval=30 \
    -o ServerAliveCountMax=6 -o LogLevel=ERROR
}

# vm_ssh CMD...: run a command on the VM as the default ubuntu user.
vm_ssh() {
  local ip opts
  ip="$(state_get VM_IP)"
  [[ -n "$ip" ]] || die "no VM address recorded"
  mapfile -t opts < <(ssh_opts)
  ssh "${opts[@]}" "ubuntu@$ip" "$@"
}

# vm_scp SRC DEST_ON_VM
vm_scp() {
  local ip opts
  ip="$(state_get VM_IP)"
  [[ -n "$ip" ]] || die "no VM address recorded"
  mapfile -t opts < <(ssh_opts)
  scp -q "${opts[@]}" "$1" "ubuntu@$ip:$2"
}

admin_password() { cat "$E2E_WORK/admin-password"; }

# The VM's address and domain must not be echoed into public logs.
mask() { if [[ -n "${GITHUB_ACTIONS:-}" && -n "$1" ]]; then echo "::add-mask::$1"; fi; }

# wait_ssh [TRIES]: wait until the VM answers over SSH (5 s between tries).
wait_ssh() {
  local i tries="${1:-60}"
  for ((i = 1; i <= tries; i++)); do
    if vm_ssh true 2>/dev/null; then return 0; fi
    sleep 5
  done
  return 1
}

# infra_failure RC LOG [INSTANCE_STATE]: classify a failed remote step. Prints
# the kind and returns 0 for failures of the CI infrastructure rather than of
# the code under test, which are worth one more attempt:
#   spot-reclaim   the instance is no longer running (spot interruption)
#   ssh            the SSH connection dropped (ssh exits 255)
#   rate-limit     a registry throttled image pulls (ECR Public "toomanyrequests")
# Anything else (a real provision failure) returns 1.
infra_failure() {
  local rc="$1" log="$2" state="${3:-}"
  [[ "$rc" -ne 0 ]] || return 1
  if [[ -n "$state" && "$state" != running ]]; then echo spot-reclaim; return 0; fi
  if [[ "$rc" -eq 255 ]] && grep -qiE 'closed by remote host|connection reset by peer|broken pipe|connection timed out|port 22: connection refused|client_loop: send disconnect' "$log" 2>/dev/null; then
    echo ssh; return 0
  fi
  if grep -qiE 'toomanyrequests|data limit exceeded|rate exceeded' "$log" 2>/dev/null; then echo rate-limit; return 0; fi
  return 1
}

# with_ssh_retry TRIES CMD...: run CMD, retrying after an SSH drop (exit 255).
with_ssh_retry() {
  local tries="$1" i rc; shift
  for ((i = 1; ; i++)); do
    rc=0; "$@" || rc=$?
    if [[ $rc -ne 255 || $i -ge $tries ]]; then return "$rc"; fi
    log "SSH connection failed (attempt $i/$tries); waiting for the VM"
    wait_ssh 24 || true
  done
}
