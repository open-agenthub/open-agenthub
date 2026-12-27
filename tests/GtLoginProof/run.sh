#!/bin/bash
set -eu
here=$(cd "$(dirname "$0")" && pwd)
export HOME=$(mktemp -d)
cd "$HOME"
export SSL_CERT_FILE="$HOME/cert.pem"
openssl req -x509 -newkey rsa:2048 -nodes -keyout key.pem -out cert.pem -subj /CN=localhost -addext subjectAltName=IP:127.0.0.1 2>/dev/null
node "$here/server.mjs" &
pid=$!
trap 'kill "$pid" || true; rm -rf "$HOME"' EXIT
sleep 1
node "$here/proof.mjs"
