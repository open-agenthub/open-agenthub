#!/usr/bin/env bash
# prepare.sh <work folder> <mod folder>: throwaway certificates, and the fleet mod with a port of its own. On the
# usual port 7681 it would talk to the session agent of the pod this runs in.
set -euo pipefail
mod="$(cd "$2" && pwd)"
mkdir -p "$1"; cd "$1"
openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.pem -days 3 -subj /CN=rig-ca 2>/dev/null
echo 'subjectAltName=DNS:claude.com,DNS:claude.ai,DNS:*.claude.com,DNS:*.claude.ai,DNS:*.anthropic.com' > san
openssl req -newkey rsa:2048 -nodes -keyout leaf.key -out leaf.csr -subj /CN=rig 2>/dev/null
openssl x509 -req -in leaf.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out leaf.pem -days 3 -extfile san 2>/dev/null
rm -rf mod; cp -r "$mod" mod; sed -i 's/127\.0\.0\.1:7681/127.0.0.1:18999/g' mod/hooks/*
