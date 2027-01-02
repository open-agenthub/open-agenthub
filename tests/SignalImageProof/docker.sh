#!/usr/bin/env bash
# docker.sh <chart of this branch> <old image>: the complete images with the chart's settings, each container without network.
# Needs docker, helm, yq, node and sudo. Never registers, verifies or links a number; the account is made up (account.mjs).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd); . "$here/lib.sh"
chart=$1 old=$2 work=$(mktemp -d)
trap 'docker ps -aq --filter label=signal-image-proof | xargs -r docker rm -f >/dev/null; sudo rm -rf "$work"' EXIT
helm template t "$chart" --set postgres.password=test --set chat.signal.enabled=true --set-string chat.signal.number=+15550000009 --set backend.replicas=1 -s templates/signal-cli.yaml > "$work/chart.yaml"
pod() { yq -r "select(.kind==\"Deployment\") | .spec.template.spec.$1" "$work/chart.yaml"; }
new=$(pod 'containers[0].image')
docker pull -q "$old" >/dev/null; docker pull -q "$new" >/dev/null
echo "new ${new%%@*}, old ${old%%@*}, $(uname -m)"

# ---- the block, before any signal-cli starts
for image in "$old" "$new"; do
  check "${image%%@*}: Java reaches the internet with network" "$(docker run --rm --entrypoint /bin/sh "$image" -c "$CERTIFICATE")" yes
  check "${image%%@*}: and not with --network none" "$(docker run --rm --network none --entrypoint /bin/sh "$image" -c "$CERTIFICATE")" no
done
[ $failed = 0 ] || { echo 'The block does not hold, so nothing else runs.'; exit 1; }

run() { docker run --label signal-image-proof --network none "$@"; }
context() { pod "containers[0].securityContext.$1"; }
check 'the chart adds capabilities' "$(context 'capabilities.add // "none"')" none
rights=(--cap-drop "$(context 'capabilities.drop[0]')" --security-opt no-new-privileges --group-add 1000 --user "$(context runAsUser):$(context runAsGroup)")
[ "$(context readOnlyRootFilesystem)" != true ] || rights+=(--read-only)
# What the chart gave up to 1.51, for the old image.
old_rights=(--cap-drop ALL --security-opt no-new-privileges --group-add 1000); for c in CHOWN DAC_OVERRIDE FOWNER SETUID SETGID SETPCAP KILL AUDIT_WRITE; do old_rights+=(--cap-add "$c"); done
environment=(); while IFS= read -r e; do environment+=(-e "$e"); done < <(pod 'containers[0].env[] | .name + "=" + .value')
home=/home/.local/share/signal-cli
# As the kubelet makes an emptyDir with fsGroup.
scratch() { sudo rm -rf "$work/scratch"; sudo mkdir "$work/scratch"; sudo chown 0:1000 "$work/scratch"; sudo chmod 2777 "$work/scratch"; }
account() { sudo rm -rf "$work/account"; node "$here/account.mjs" "$work/account"; sudo chown -R 1000:1000 "$work/account"; }
init() { scratch; run --rm --user 1000:1000 --group-add 1000 --read-only --cap-drop ALL --security-opt no-new-privileges -v "$work/scratch:/scratch" -v "$work/account:$home" --entrypoint /bin/sh "$1" -c "$(pod 'initContainers[0].command[2]')"; }
start() { docker rm -f service >/dev/null 2>&1 || true; run -d --name service "${rights[@]}" "${environment[@]}" -v "$work/scratch/run:/run" -v "$work/scratch/tmp:/tmp" -v "$work/account:$home" "$1" >/dev/null; }
# The old chart: no prepared /run, no receive mode.
start_old() { docker rm -f service >/dev/null 2>&1 || true; run -d --name service "${old_rights[@]}" -e MODE=json-rpc -v "$work/account:$home" "$old" >/dev/null; }
answers() { until_ok docker exec service curl -sf http://127.0.0.1:8080/v1/about && echo yes || echo no; }
says() { # <text>: the newest lines of signal-cli, wherever the image writes them
  for _ in $(seq 20); do { docker logs service 2>&1; docker exec service sh -c 'cat /var/log/signal-cli-json-rpc-1/*.log 2>/dev/null' || true; } | grep -F "$1" >/dev/null && { echo yes; return; }; sleep 2; done; echo no; }
loaded='Error while checking account' refused='Config file was created by a more recent version'

# ---- why /run is prepared
account; docker rm -f service >/dev/null 2>&1 || true
run -d --name service "${rights[@]}" "${environment[@]}" -v "$work/account:$home" "$new" >/dev/null
check 'without the prepared /run the new image ends' "$(timeout 60 docker wait service >/dev/null && echo yes || echo no)" yes; docker logs service 2>&1 | words

# ---- the update
account; start_old
check 'old image, old chart: service answers' "$(answers)" yes
check 'old image opens the account' "$(says "$loaded")" yes
docker stop -t 20 service >/dev/null; check 'versions before the update' "$(versions "$work/account/data")" '10 27'
check 'init container of the chart copies' "$(init "$new" | grep -c 'was copied')" 1
check 'versions of the copy' "$(versions "$work/account/data-before-0.14.8")" '10 27'
start "$new"
check 'new image: service answers' "$(answers)" yes; [ $failed = 0 ] || { docker ps -a --filter name=service --format '{{.Status}}'; docker logs service 2>&1 | words; }
check 'new image opens the account' "$(says "$loaded")" yes
check 'user of the service' "$(docker exec service sh -c 'for p in /proc/[0-9]*; do [ "$(cat $p/comm 2>/dev/null)" = java ] && stat -c %u $p; done' | sort -u)" 1000
check 'the root filesystem is read-only' "$(docker exec service sh -c 'touch /x 2>/dev/null && echo no || echo yes')" yes
check 'rights in effect, and rights it could get' "$(docker exec service awk '/^Cap(Eff|Bnd)/{print $2}' /proc/1/status | sort -u)" 0000000000000000
docker stop -t 20 service >/dev/null; check 'versions after the update' "$(versions "$work/account/data")" '11 32'
before=$(sudo stat -c %Y.%i "$work/account/data-before-0.14.8"); check 'second start copies nothing' "$(init "$new" | wc -l)" 0
check 'and leaves the copy alone' "$([ "$before" = "$(sudo stat -c %Y.%i "$work/account/data-before-0.14.8")" ] && echo yes)" yes
start "$new"; check 'new image answers after the second start' "$(answers)" yes; docker stop -t 20 service >/dev/null

# ---- the way back
start_old; check 'old image refuses the raised account' "$(says "$refused")" yes; docker stop -t 20 service >/dev/null
sudo mv "$work/account/data" "$work/account/data-after"; sudo mv "$work/account/data-before-0.14.8" "$work/account/data"
start_old; check 'old image opens the copy' "$(says "$loaded")" yes; check 'and answers' "$(answers)" yes; docker stop -t 20 service >/dev/null

# ---- an installation that keeps the old image with the new chart
account; before=$(sudo find "$work/account" -type f -exec sha256sum {} + | sort | sha256sum)
check 'old image, new chart: stopped with the reason' "$(init "$old" 2>&1 | grep -c 'Remove chat.signal.image from your values, or set it to the full name of an image from 0.102 on')" 1
check 'nothing changed' "$([ "$before" = "$(sudo find "$work/account" -type f -exec sha256sum {} + | sort | sha256sum)" ] && echo yes)" yes
scratch; sudo mkdir "$work/scratch/run" "$work/scratch/tmp"; sudo chown 1000:1000 "$work/scratch/run" "$work/scratch/tmp"
start "$old"; check 'without that the old image would end by itself' "$(timeout 60 docker wait service >/dev/null && echo yes || echo no)" yes; docker logs service 2>&1 | words
finish
