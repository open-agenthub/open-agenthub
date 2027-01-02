#!/usr/bin/env bash
# steps.sh <image>: starts the image as root without restrictions, then adds the chart's settings one at a time, to see
# which of them it does not bear. Every container is without network and without an account. Shows, does not judge.
set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd)/lib.sh"
image=$1 work=$(mktemp -d)
trap 'docker rm -f step >/dev/null 2>&1 || true; sudo rm -rf "$work"' EXIT
docker pull -q "$image" >/dev/null
step() { # <name> <docker options...>
  local name=$1; shift; docker rm -f step >/dev/null 2>&1 || true; sudo rm -rf "$work/data" "$work/run"
  sudo mkdir "$work/data" "$work/run"; sudo chown 1000:1000 "$work/data" "$work/run"; sudo chmod 755 "$work/run"
  docker run -d --name step --network none -e MODE=json-rpc -v "$work/data:/home/.local/share/signal-cli" "$@" "$image" >/dev/null
  local up; up=$(TRIES=20 until_ok docker exec step curl -sf http://127.0.0.1:8080/v1/about && echo yes || echo no)
  echo "STEP $name: answers $up, $(docker ps -a --filter name=step --format '{{.Status}}')"
  if [ "$up" != yes ]; then docker logs step 2>&1 | words; fi
}
chart_rights=(--cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER --cap-add SETUID --cap-add SETGID --cap-add SETPCAP --cap-add KILL --cap-add AUDIT_WRITE)
own_run=(-v "$work/run:/run")
step 'root, no restrictions' --user 0:0
step 'user of the image' 
step 'user of the image, own /run' "${own_run[@]}"
step '+ no new privileges' "${own_run[@]}" --security-opt no-new-privileges
step '+ all capabilities dropped' "${own_run[@]}" --security-opt no-new-privileges --cap-drop ALL
step 'the same with the capabilities of the chart' "${own_run[@]}" --security-opt no-new-privileges --cap-drop ALL "${chart_rights[@]}"
step '+ manual receiving and Java options' "${own_run[@]}" --security-opt no-new-privileges --cap-drop ALL -e JSON_RPC_RECEIVE_MODE=manual -e 'JAVA_OPTS=-XX:+IgnoreUnrecognizedVMOptions -XX:-UseBASE64Intrinsics'
# Docker mounts a tmpfs without exec, and signal-cli loads a library from /tmp. An emptyDir allows it.
step '+ read-only root, /tmp in memory' "${own_run[@]}" --security-opt no-new-privileges --cap-drop ALL --read-only --tmpfs /tmp:exec
