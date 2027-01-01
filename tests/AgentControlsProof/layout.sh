#!/usr/bin/env bash
# The CLI children and their home must be isolated from the session running the proof.
set -eu
R=${R:?use an empty scratch directory}
mkdir -p "$R"/{rt,tmp,ws,bin,etc}
for d in common claude codex opencode openclaw files browser sessions network skills; do
  cp -r "agent-runtime/$d" "$R/rt/"
done
cp agent-runtime/session-agent/{server.js,package.json} "$R/rt/"
ln -s /opt/session-agent/node_modules "$R/rt/node_modules"
find "$R/rt" -type f \( -name '*.sh' -o -name '*.js' -o -name '*.mjs' -o -name '*.toml' \) -exec sed -i \
  -e "s#\\([\"' =]\\)/tmp/#\\1$R/tmp/#g" -e "s#/opt/session-agent#$R/rt#g" \
  -e "s#/secrets/#$R/secrets/#g" -e "s#/etc/opencode/#$R/etc/#g" {} +
node "$R/rt/opencode/managed-config.js" "$R/etc/opencode.json" "$R/rt/opencode" >/dev/null
git -C "$R/ws" init -q
sed "s#/usr/local/bin/openclaw#$CLI/openclaw#" tests/OpenClawSystemPromptProof/openclaw-wrapper.sh >"$R/bin/openclaw"
chmod +x "$R/bin/openclaw"
