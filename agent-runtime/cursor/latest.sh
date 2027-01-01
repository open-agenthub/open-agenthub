#!/usr/bin/env bash
# Prints the pin of the newest Cursor CLI, as the three lines stand in the Dockerfile. Used by the nightly check and by
# whoever raises the version; docs/agent-runtime-updates.md says what to run before that.
set -euo pipefail
site=https://downloads.cursor.com/lab
version="$(curl -fsSL --retry 3 https://cursor.com/install | sed -nE 's|.*downloads\.cursor\.com/lab/([0-9]{4}\.[0-9]{2}\.[0-9]{2}-[0-9a-f]+)/.*|\1|p' | head -1)"
[ -n "$version" ] || { echo "cursor.com/install names no version any more; look at the script." >&2; exit 1; }
echo "ARG CURSOR_AGENT_VERSION=$version"
for arch in AMD64:x64 ARM64:arm64; do
  sha="$(curl -fsS --retry 3 "$site/$version/linux/${arch#*:}/agent-cli-package.tar.gz.sha256" | grep -oE '^[0-9a-f]{64}')"
  echo "ARG CURSOR_AGENT_SHA256_${arch%%:*}=$sha"
done
