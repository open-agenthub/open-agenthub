#!/usr/bin/env bash
set -euo pipefail
namespace=$1
failure=$2
output=$3
deadline=$((SECONDS + 60))
logs="$output/$failure-pods.log"
touch "$logs"

# The old deployment can still serve traffic during a failed upgrade. Only the
# attempted configuration can prove that this issuer was refused.
while (( SECONDS < deadline )); do
  checksum=$(kubectl -n "$namespace" --request-timeout=5s get deployment agenthub-backend \
    -o jsonpath='{.spec.template.metadata.annotations.checksum/config}') || checksum=
  if [[ -n "$checksum" ]]; then
    pods=$(kubectl -n "$namespace" --request-timeout=5s get pods -l app=agenthub-backend -o json |
      jq -r --arg checksum "$checksum" '.items[] | select(.metadata.deletionTimestamp == null and
        .metadata.annotations["checksum/config"] == $checksum) | .metadata.name') || pods=
    for pod in $pods; do
      # Startup refusal exits the process. A replacement may have an empty log
      # while the failed attempt is already available through --previous.
      for previous in false true; do
        if kubectl -n "$namespace" --request-timeout=5s logs "$pod" -c backend --previous="$previous" --tail=30 \
            >"$output/attempt.log" 2>&1 && grep -Fq 'FATAL: OIDC startup validation failed' "$output/attempt.log"; then
          cat "$output/attempt.log" >>"$logs"
          exit 0
        fi
        printf '%s previous=%s\n' "$pod" "$previous" >>"$logs"
        cat "$output/attempt.log" >>"$logs"
      done
    done
  fi
  sleep 2
done

echo "No OIDC startup refusal found for the $failure issuer within 60 seconds" >&2
tail -n 100 "$logs" >&2
kubectl -n "$namespace" --request-timeout=5s get pods -l app=agenthub-backend -o wide >&2 || true
exit 1
