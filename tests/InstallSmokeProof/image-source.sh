#!/usr/bin/env bash
# image-source.sh [normal|blocked|refused]: where the k3s of the install check gets Docker Hub images from.
# Runs before the installer; k3s reads the file when it starts.
set -euo pipefail
mode="${1:-normal}"
mirror=https://mirror.gcr.io

# A hosted runner shares its address with many others, and Docker Hub counts pulls without a sign-in by address:
# "429 Too Many Requests" for postgres failed a run on main (#1157). When the mirror does not have an image, k3s
# asks Docker Hub after all.
case "$mode" in
  normal) ;;
  blocked | refused)
    echo "::warning::Docker Hub is blocked for a proof ($mode)"
    echo "127.0.0.1 registry-1.docker.io auth.docker.io" | sudo tee -a /etc/hosts >/dev/null
    if curl --noproxy '*' --connect-timeout 5 -sS https://registry-1.docker.io/v2/; then
      echo "::error::Docker Hub is still reachable" >&2; exit 1
    fi ;;
  *) echo "usage: image-source.sh [normal|blocked|refused]" >&2; exit 2 ;;
esac
if [ "$mode" = refused ]; then
  nohup python3 "$(dirname "$0")/refuse-postgres.py" "$mirror" >/tmp/refuse-postgres.log 2>&1 &
  mirror=http://127.0.0.1:5999
  curl --retry 10 --retry-connrefused --retry-delay 1 -sS -o /dev/null "$mirror/v2/"
fi

sudo mkdir -p /etc/rancher/k3s
printf 'mirrors:\n  docker.io:\n    endpoint:\n      - "%s"\n' "$mirror" | sudo tee /etc/rancher/k3s/registries.yaml
