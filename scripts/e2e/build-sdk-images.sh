#!/usr/bin/env bash
# Build the examples/sdk-apps images (Node API, React, Angular) on the CI runner
# for deploy-sdk-apps.sh. The three builds run in parallel. They need no VM, only
# its domain (baked into the React build), so provision.sh starts this in the
# background while the VM provisions; deploy-sdk-apps.sh reuses the result when
# it was built for the same domain and builds again otherwise.
#
#   build-sdk-images.sh           build, then record the domain in $E2E_WORK/sdk-images.ok
#   build-sdk-images.sh --check   exit 0 if images for the current domain are ready
set -euo pipefail
source "$(dirname "$0")/lib.sh"

domain="${E2E_DOMAIN:-$(state_get DOMAIN)}"
[[ -n "$domain" ]] || die "no VM recorded; run aws-vm.sh launch first"
node_host="sdk-demo-apps-development.${domain}"
marker="$E2E_WORK/sdk-images.ok"
images=(sdk-node-api:local sdk-react-web:local sdk-angular-web:local)

ready() {
  [[ -f "$marker" && "$(cat "$marker")" == "$node_host" ]] || return 1
  docker image inspect "${images[@]}" >/dev/null 2>&1
}

if [[ "${1:-}" == --check ]]; then ready; exit; fi

rm -f "$marker"
cd "$E2E_ROOT"
logs="$E2E_WORK/sdk-images"
mkdir -p "$logs"
start=$(date +%s)
# Host network: the platform's host firewall drops forwarded traffic from
# docker0 when the harness runs on the VM itself (npm installs then hang).
docker build --network host -q -f examples/sdk-apps/node-api/Dockerfile -t sdk-node-api:local . > "$logs/node-api.log" 2>&1 &
p1=$!
docker build --network host -q -f examples/sdk-apps/react-web/Dockerfile --build-arg "VITE_API_URL=https://${node_host}" -t sdk-react-web:local . > "$logs/react-web.log" 2>&1 &
p2=$!
docker build --network host -q -f examples/sdk-apps/angular-web/Dockerfile -t sdk-angular-web:local . > "$logs/angular-web.log" 2>&1 &
p3=$!
rc=0
for p in $p1 $p2 $p3; do wait "$p" || rc=1; done
if [[ $rc -ne 0 ]]; then
  for f in "$logs"/*.log; do echo "--- ${f##*/}"; tail -n 30 "$f"; done >&2
  die "SDK app image build failed after $(( $(date +%s) - start ))s"
fi
printf '%s' "$node_host" > "$marker"
log "SDK app images built in $(( $(date +%s) - start ))s"
