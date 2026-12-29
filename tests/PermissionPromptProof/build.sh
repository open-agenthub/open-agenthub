#!/bin/bash
# /opt/session-agent as the claude image lays it out: build.sh <agent-runtime dir> <out dir>
set -e
rm -rf "$2"; mkdir -p "$2"
cp "$1/session-agent/server.js" "$1/session-agent/package.json" "$2/"
cp -r "$1/common" "$1/claude" "$1/files" "$1/browser" "$2/"
cp -r /opt/session-agent/node_modules "$2/node_modules"
chmod +x "$2"/claude/hooks/*.sh "$2"/common/*.sh
