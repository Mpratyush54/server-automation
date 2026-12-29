#!/usr/bin/env bash
# Runs on the e2e VM as root (run-checks.sh: vm_ssh "sudo bash -s"): `platformctl status`
# must exit 0, and a component the profile does not install must never show as unhealthy.
#
#   $1  profile: minimal | full
#
# Prints the status output, then one line per problem. Exits 1 on any problem.
set -uo pipefail

profile="${1:-minimal}"
# Components `platformctl status` lists that only the full profile installs.
case "$profile" in
  full) not_installed=() ;;
  *) not_installed=("ArgoCD" "Grafana" "Portainer") ;;
esac

out="$(platformctl status 2>&1)"
code=$?
# Drop colour codes so the lines can be matched.
plain="$(printf '%s\n' "$out" | sed -E 's/\x1b\[[0-9;]*[A-Za-z]//g')"
printf '%s\n' "$plain"
echo "-- platformctl status exit code: $code"

problems=0
mapfile -t unhealthy < <(printf '%s\n' "$plain" | sed -nE 's/^[[:space:]]*✗[[:space:]]+(.+)$/\1/p' | sed -E 's/[[:space:]]+$//')

for name in "${unhealthy[@]}"; do
  [[ -n "$name" ]] || continue
  extra=0
  for skip in "${not_installed[@]}"; do
    [[ "$name" == "$skip"* ]] && extra=1
  done
  if (( extra )); then
    echo "PROBLEM: '$name' shows as unhealthy, but the $profile profile does not install it (status should say 'not installed')"
  else
    echo "PROBLEM: '$name' is installed and unhealthy"
  fi
  problems=1
done

if (( code != 0 )); then
  echo "PROBLEM: platformctl status exited $code"
  problems=1
fi

if (( problems )); then
  exit 1
fi
echo "OK: every installed component is healthy (profile $profile)"
