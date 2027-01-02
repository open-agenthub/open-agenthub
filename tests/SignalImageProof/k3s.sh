#!/usr/bin/env bash
# k3s.sh <chart of this branch> <old chart> [<chart of the release before>]: the update and the way back on a real kubelet and a real volume with fsGroup.
# For a disposable machine: installs k3s and cuts the pod network off from everything outside.
set -euo pipefail
[ "${GITHUB_ACTIONS:-}" = true ] || { echo 'Only for a GitHub runner: it installs k3s and changes the firewall.'; exit 1; }
here=$(cd "$(dirname "$0")" && pwd); . "$here/lib.sh"
chart=$1 old_chart=$2 work=$(mktemp -d)
render() { helm template t "$1" --namespace agenthub --set postgres.password=test --set chat.signal.enabled=true --set-string chat.signal.number=+15550000009 --set backend.replicas=1 -s templates/signal-cli.yaml | yq 'select(.kind != "PersistentVolumeClaim")'; }
render "$chart" > "$work/new.yaml"; render "$old_chart" > "$work/old.yaml"
image() { yq -r 'select(.kind=="Deployment") | .spec.template.spec.containers[0].image' "$1"; }
new=$(image "$work/new.yaml") old=$(image "$work/old.yaml")

curl -sfL https://get.k3s.io | INSTALL_K3S_VERSION=$K3S_VERSION INSTALL_K3S_EXEC='--disable traefik --write-kubeconfig-mode 644' sh - >/dev/null 2>&1
export KUBECONFIG=/etc/rancher/k3s/k3s.yaml; k() { kubectl -n agenthub "$@"; }
until_ok kubectl get serviceaccount default; kubectl create namespace agenthub >/dev/null; until_ok k get serviceaccount default
sudo k3s crictl pull "$old" >/dev/null; sudo k3s crictl pull "$new" >/dev/null
# fsGroup does not count for the hostPath volumes that k3s makes otherwise.
address=$(getent ahostsv4 example.com | awk 'NR==1{print $1}')
k apply -f - >/dev/null <<Y
apiVersion: v1
kind: PersistentVolumeClaim
metadata: { name: agenthub-signal-cli, annotations: { volumeType: local } }
spec: { accessModes: [ReadWriteOnce], resources: { requests: { storage: 1Gi } } }
---
apiVersion: v1
kind: Pod
metadata: { name: look }
spec:
  securityContext: { fsGroup: 1000 }
  hostAliases: [{ ip: "$address", hostnames: [example.com] }]
  containers: [{ name: look, image: "$new", command: [sleep, "3600"], volumeMounts: [{ name: data, mountPath: /data }] }]
  volumes: [{ name: data, persistentVolumeClaim: { claimName: agenthub-signal-cli } }]
Y
k wait --for=condition=Ready pod/look --timeout=240s >/dev/null
echo "$(kubectl get node -o jsonpath='{.items[0].status.nodeInfo.kubeletVersion}'), new ${new%%@*}, old ${old%%@*}"

# ---- the block, before any signal-cli starts. raw/PREROUTING comes before every rule that k3s adds later.
reaches() { k exec look -- /bin/sh -c "$CERTIFICATE"; }
check 'Java in a pod reaches the internet' "$(reaches)" yes
sudo iptables -t raw -N PROOF
for inside in 10.42.0.0/16 10.43.0.0/16; do sudo iptables -t raw -A PROOF -d $inside -j RETURN; done
sudo iptables -t raw -A PROOF -j DROP; sudo iptables -t raw -I PREROUTING -s 10.42.0.0/16 -j PROOF
sudo ip6tables -t raw -I PREROUTING -i cni0 -j DROP
check 'and not after the block' "$(reaches)" no
check 'packets were dropped' "$(sudo iptables -t raw -L PROOF -vnx | awk '$3=="DROP"{print ($1>0)?"yes":"no"}')" yes
check 'global IPv6 addresses in a pod' "$(k exec look -- sh -c "awk '\$4==\"00\"' /proc/net/if_inet6 2>/dev/null | wc -l")" 0
[ $failed = 0 ] || { echo 'The block does not hold, so nothing else runs.'; exit 1; }

volume=$(kubectl get pv "$(k get pvc agenthub-signal-cli -o jsonpath='{.spec.volumeName}')" -o jsonpath='{.spec.local.path}'); [ -n "$volume" ]
check 'kind of volume takes fsGroup' "$(k exec look -- stat -c %g /data)" 1000
node "$here/account.mjs" "$work/account"; sudo cp -r "$work/account/data" "$volume/"; sudo chown -R 1000:1000 "$volume/data"

name=deployment/agenthub-signal-cli copy=$volume/data-before-0.14.8
ready() { k rollout status $name --timeout=240s >/dev/null 2>&1 && until_ok k exec $name -c signal-cli -- curl -sf http://127.0.0.1:8080/v1/about && echo yes || echo no; }
says() { for _ in $(seq 20); do { k logs $name -c signal-cli 2>/dev/null; k exec $name -c signal-cli -- sh -c 'cat /var/log/signal-cli-json-rpc-1/*.log 2>/dev/null' 2>/dev/null || true; } | grep -F "$1" >/dev/null && { echo yes; return; }; sleep 2; done; echo no; }
down() { k scale $name --replicas=0 >/dev/null; k wait --for=delete pod -l app=agenthub-signal-cli --timeout=120s >/dev/null 2>&1 || true; }
loaded='Error while checking account' refused='Config file was created by a more recent version'

k apply -f "$work/old.yaml" >/dev/null; check 'old chart: service answers' "$(ready)" yes; check 'opens the account' "$(says "$loaded")" yes
check 'versions before the update' "$(versions "$volume/data")" '10 27'

k apply -f "$work/new.yaml" >/dev/null; check 'update: service answers' "$(ready)" yes; [ $failed = 0 ] || { k get pods; k logs $name -c signal-cli | words; }
check 'the account was copied' "$(k logs $name -c keep-account | grep -c 'was copied')" 1
check 'versions of the copy' "$(versions "$copy")" '10 27'
check 'owner and rights of the copy are those of the account' "$(sudo stat -c '%u %a' "$copy/100001")" "$(sudo stat -c '%u %a' "$volume/data/100001")"
check 'opens the account' "$(says "$loaded")" yes; check '/run belongs to' "$(k exec $name -c signal-cli -- stat -c %u /run)" 1000
check 'rights in effect' "$(k exec $name -c signal-cli -- awk '/^CapEff/{print $2}' /proc/1/status)" 0000000000000000
check 'rights it could get' "$(k exec $name -c signal-cli -- awk '/^CapBnd/{print $2}' /proc/1/status)" 0000000000000000
check 'the root filesystem is read-only' "$(k exec $name -c signal-cli -- sh -c 'touch /x 2>/dev/null && echo no || echo yes')" yes
check 'no service account token' "$(k exec $name -c signal-cli -- sh -c '[ -e /var/run/secrets/kubernetes.io ] && echo no || echo yes')" yes
check 'versions after the update' "$(versions "$volume/data")" '11 32'

before=$(sudo stat -c %Y.%i "$copy"); k rollout restart $name >/dev/null; check 'second start: service answers' "$(ready)" yes
check 'copies nothing' "$(k logs $name -c keep-account | wc -l) $([ "$before" = "$(sudo stat -c %Y.%i "$copy")" ] && echo same)" '0 same'

if [ -n "${3:-}" ]; then
  render "$3" > "$work/between.yaml"; k apply -f "$work/between.yaml" >/dev/null; check 'rollback to the release before: service answers' "$(ready)" yes
  k apply -f "$work/new.yaml" >/dev/null; check 'update from it: service answers' "$(ready)" yes; check 'opens the account' "$(says "$loaded")" yes
fi

down; k apply -f "$work/old.yaml" >/dev/null; k scale $name --replicas=1 >/dev/null
check 'rollback without the copy: refused' "$(says "$refused")" yes
down; sudo mv "$volume/data" "$volume/data-after"; sudo mv "$copy" "$volume/data"; k scale $name --replicas=1 >/dev/null
check 'rollback with the copy: service answers' "$(ready)" yes; check 'opens the account' "$(says "$loaded")" yes

# ---- an image that starts as root, set by hand with the new chart
down; yq "(select(.kind==\"Deployment\") | .spec.template.spec[\"containers\",\"initContainers\"][0].image) = \"$old\"" "$work/new.yaml" | k apply -f - >/dev/null; k scale $name --replicas=1 >/dev/null
check 'old image, new chart: stopped with the reason' "$(for _ in $(seq 30); do k logs $name -c keep-account 2>/dev/null | grep -F 'Remove chat.signal.image from your values, or set it to the full name of an image from 0.102 on' >/dev/null && { echo yes; break; }; sleep 2; done)" yes
check 'versions are as before' "$(versions "$volume/data")" '10 27'
finish
