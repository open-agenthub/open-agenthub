#!/usr/bin/env bash
# pull-errors.sh: names every image the cluster could not pull, as an error at the top of the run.
# Without it the last line of a failed install is "agenthub-backend not ready", and the reason, a database whose image
# was refused, stands hundreds of lines further down (#1157).
set -euo pipefail

# All namespaces: k3s pulls its own images from Docker Hub too. Only what is still waiting: a pull that
# worked at the second try is not why the job failed.
errors=$(kubectl get pods -A -o json | jq -r '
  .items[] | .metadata as $pod
  | (.status.initContainerStatuses // []) + (.status.containerStatuses // []) | .[]
  | select(.state.waiting.reason // "" | IN("ErrImagePull", "ImagePullBackOff"))
  | "\($pod.namespace)/\($pod.name) has no image \(.image): \(.state.waiting.message // .state.waiting.reason)"
  | gsub("[\r\n]+"; " ")' | sort -u)
[ -n "$errors" ] || { echo "No image pull is failing."; exit 0; }
# GitHub decodes %25, %0A and %0D in an annotation, so an escape in the registry's answer would not be shown as it is.
while IFS= read -r error; do echo "::error title=Image pull failed::${error//%/%25}"; done <<<"$errors"
if grep -q "429 Too Many Requests" <<<"$errors"; then
  echo "The registry limits how many images this address may pull. That is not a fault of the change under test; run the job again later."
fi
