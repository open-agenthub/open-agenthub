#!/bin/sh
set -eu
case "$1" in
  amd64) sha=75ec6a309b9594c4aad0b36dfd64ebd0e8563ac0cdb51bc000371a247bcb2ef0 ;;
  arm64) sha=83617a4a56ac34288f03bc09e0e7d656d503e31b3300eb1bcee9d2cd0297d408 ;;
  *) exit 1 ;;
esac
version=2.3.0
file=$(mktemp)
trap 'rm -f "$file"' EXIT
name="gitea-cli-${version}-linux-${1}.xz"
# Two servers of the same project: one outage must not stop every image build (#1029). The checksum
# below decides whether the file is the right one, wherever it came from.
curl -fsSL --retry 3 --connect-timeout 20 "https://dl.gitea.com/gitea-cli/${version}/${name}" -o "$file" ||
  curl -fsSL --retry 5 --connect-timeout 20 "https://gitea.com/gitea/cli/releases/download/v${version}/${name}" -o "$file"
echo "$sha  $file" | sha256sum -c -
xz -dc "$file" > /usr/local/bin/gt
chmod 755 /usr/local/bin/gt
