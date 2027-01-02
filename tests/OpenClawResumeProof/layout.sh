#!/usr/bin/env bash
set -eu
: "${R:?use an empty scratch directory}" "${CLI:?directory containing openclaw}"
mkdir -p "$R"/{rt,tmp,ws,bin}
cp -r agent-runtime/{common,openclaw,files,browser,sessions,network,skills} "$R/rt/"
ln -s /opt/session-agent/node_modules "$R/rt/node_modules"
find "$R/rt" -type f \( -name '*.sh' -o -name '*.js' -o -name '*.mjs' \) -exec sed -i \
  -e "s#\\([\"' =]\\)/tmp/#\\1$R/tmp/#g" -e "s#/opt/session-agent#$R/rt#g" \
  -e "s#/secrets/#$R/secrets/#g" {} +
chmod +x "$R"/rt/common/*.sh
git -C "$R/ws" init -q
sed "s#/usr/local/bin/openclaw#$CLI/openclaw#" tests/OpenClawSystemPromptProof/openclaw-wrapper.sh >"$R/bin/openclaw"
chmod +x "$R/bin/openclaw"
