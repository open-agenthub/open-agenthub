#!/bin/sh
set -eu

lease_token=${AGENTHUB_BROWSER_LEASE_TOKEN:-}
unset AGENTHUB_BROWSER_LEASE_TOKEN
export DISPLAY=:99
SCREEN="${AGENTHUB_BROWSER_SCREEN:-2560x1600}"
X11_SOCKET_DIR="${AGENTHUB_BROWSER_X11_SOCKET_DIR:-/tmp/.X11-unix}"
# Overridable for the same reason as the socket directory: the entrypoint test runs this
# script outside its image, where /data is neither present nor creatable.
DATA_DIR="${AGENTHUB_BROWSER_DATA_DIR:-/data}"
X11_READY_ATTEMPTS="${AGENTHUB_BROWSER_X11_READY_ATTEMPTS:-100}"
PIDS=""
SUPERVISOR_PID=""
STOPPING=0

case "$X11_READY_ATTEMPTS" in
  ''|*[!0-9]*|0) X11_READY_ATTEMPTS=100 ;;
esac

start_child() {
  "$@" &
  CHILD_PID=$!
  PIDS="$PIDS $CHILD_PID"
}

stop_children() {
  [ "$STOPPING" -eq 1 ] && return
  STOPPING=1

  if [ -n "$SUPERVISOR_PID" ] && kill -0 "$SUPERVISOR_PID" 2>/dev/null; then
    kill -TERM "$SUPERVISOR_PID" 2>/dev/null || true
    attempts=0
    while kill -0 "$SUPERVISOR_PID" 2>/dev/null && [ "$attempts" -lt 47 ]; do
      sleep 1
      attempts=$((attempts + 1))
    done
  fi

  for pid in $PIDS; do
    [ "$pid" = "$SUPERVISOR_PID" ] || kill -TERM "$pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
}

trap 'stop_children; exit 0' TERM INT
trap 'stop_children' EXIT

mkdir -p "$DATA_DIR/chromium" "$DATA_DIR/home" /tmp/runtime "$X11_SOCKET_DIR"

start_child Xvfb :99 -screen 0 "${SCREEN}x24" -nolisten tcp
XVFB_PID=$CHILD_PID
attempt=0
while [ ! -e "$X11_SOCKET_DIR/X99" ]; do
  if ! kill -0 "$XVFB_PID" 2>/dev/null; then
    wait "$XVFB_PID" || status=$?
    echo "[browser-runtime] Xvfb exited before display :99 became ready: status=${status:-0}" >&2
    exit "${status:-1}"
  fi
  if [ "$attempt" -ge "$X11_READY_ATTEMPTS" ]; then
    echo "[browser-runtime] display :99 did not become ready" >&2
    exit 1
  fi
  attempt=$((attempt + 1))
  sleep 0.1
done

# --enable-unsafe-swiftshader: a browser pod has no GPU, so Chromium runs its GPU process on the
# Mesa software GL that Xvfb pulls in, and it blocklists WebGL on that. It used to switch to its
# bundled SwiftShader by itself; that fallback is now opt-in, and without the switch every
# getContext('webgl'|'webgl2') returns null. Only WebGL moves to SwiftShader: compositing and
# raster stay on the software path they were on. --use-angle=swiftshader and
# --ignore-gpu-blocklist also yield a context, but put every page's compositing on a CPU
# rasteriser and more than double the CPU of a page that never asks for WebGL.
# docs/browser-security.md says what "unsafe" means for this pod.
export AGENTHUB_BROWSER_LEASE_TOKEN="$lease_token"
start_child node /opt/browser/supervisor.mjs chromium \
  --display=:99 \
  --no-first-run \
  --no-default-browser-check \
  --no-sandbox \
  --disable-background-networking \
  --disable-component-update \
  --disable-sync \
  --enable-unsafe-swiftshader
SUPERVISOR_PID=$CHILD_PID
unset AGENTHUB_BROWSER_LEASE_TOKEN
# -nosel: x11vnc would otherwise push every copy made in Chromium to all connected viewers,
# view-only ones included. The clipboard goes through the supervisor instead, per request and
# only for a viewer allowed to control the browser.
# A fresh directory keeps socket names private and independent across restarts.
sockets=$(mktemp -d)
start_child x11vnc -display :99 -no6 -forever -shared -nosel -xrandr resize -nopw -rfbport 0 -rfbportv6 0 -unixsock "$sockets/control"
start_child x11vnc -display :99 -no6 -forever -shared -nosel -viewonly -xrandr resize -nopw -rfbport 0 -rfbportv6 0 -unixsock "$sockets/view"
AGENTHUB_BROWSER_VIEWER_TOKEN=$(printf '%s' "$lease_token" | python3 "$(dirname "$0")/viewer_auth.py")
unset lease_token
export AGENTHUB_BROWSER_VIEWER_TOKEN
start_child env PYTHONPATH="$(dirname "$0")${PYTHONPATH:+:$PYTHONPATH}" websockify --auth-plugin viewer_auth.ViewerAuth --unix-target "$sockets/control" 0.0.0.0:6080
start_child env PYTHONPATH="$(dirname "$0")${PYTHONPATH:+:$PYTHONPATH}" websockify --auth-plugin viewer_auth.ViewerAuth --unix-target "$sockets/view" 0.0.0.0:6082
unset AGENTHUB_BROWSER_VIEWER_TOKEN
while :; do
  for pid in $PIDS; do
    if ! kill -0 "$pid" 2>/dev/null; then
      wait "$pid" || status=$?
      echo "[browser-runtime] required process exited: pid=$pid status=${status:-0}" >&2
      exit "${status:-1}"
    fi
  done
  sleep 1
done
