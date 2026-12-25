#!/bin/sh
set -eu
case "$1" in
  amd64) sha=6fc39a36d9d326ad1f2fbd08cf07f317fce8e16a9355422b104aade14b25c8e6 ;;
  arm64) sha=becd84f74bf15ca7da6aa423418575c48f17f444f3a696d2c325ebd372a27e5b ;;
  *) exit 1 ;;
esac
version=2.0.0
file=$(mktemp)
trap 'rm -f "$file"' EXIT
curl -fsSL "https://gitea.com/gitea/cli/releases/download/v${version}/gitea-cli-${version}-linux-${1}.xz" -o "$file"
echo "$sha  $file" | sha256sum -c -
xz -dc "$file" > /usr/local/bin/gt
chmod 755 /usr/local/bin/gt
