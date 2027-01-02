#!/usr/bin/env bash
# copy.sh: what keep-signal-account.sh does with accounts in every state. Made-up files only, no image, no service. Not as root.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd); . "$here/lib.sh"
[ "$(id -u)" != 0 ] || { echo 'Not as root: root can read and write everything.'; exit 1; }
script=$here/../../helm/open-agenthub/files/keep-signal-account.sh work=$(mktemp -d); trap 'chmod -R u+rwx "$work"; rm -rf "$work"' EXIT
mkdir -p "$work/new/signal-cli-0.14.10" "$work/edge/signal-cli-0.14.8" "$work/old/signal-cli-0.14.7" "$work/stub"; r=$work/root d=$r/data c=$r/data-before-0.14.8
account() { chmod -R u+rwx "$r" 2>/dev/null; rm -rf "$r"; mkdir -p "$d/123.d"; echo "{\"version\" : $1, \"x\":\"test\"}" > "$d/123"; echo db > "$d/123.d/account.db"; echo '{"accounts":[]}' > "$d/accounts.json"; cp -a "$d" "$work/before-run"; }
run() { out=$(PATH="${STUB:+$STUB:}$PATH" sh "$script" "$r" "$work/${IMAGE:-new}" "$work/${ENTRYPOINT:-none}" 2>&1); code=$?; }
# <name> <exit code> <copy: yes no> <text in the log or ->
expect() {
  local copied=no; [ -d "$c" ] && diff -r "$work/before-run" "$c" >/dev/null 2>&1 && copied=yes
  local said=yes; [ "$4" = - ] && { [ -z "$out" ] || said=no; } || case "$out" in *"$4"*) ;; *) said=no ;; esac
  check "$1" "$code $copied $said" "$2 $3 yes"
  case "$out" in *15550000009*) check "$1: number in the log" yes no ;; esac
  [ ! -e "$c.part" ] || check "$1: half copy left" yes no
  chmod -R u+rwx "$r"; diff -r "$work/before-run" "$d" >/dev/null 2>&1 || check "$1: account unchanged" no yes
  rm -rf "$work/before-run"
}
account 10; run; expect 'old account' 0 yes 'was copied'
account 10; IMAGE=edge run; expect 'first version that raises it' 0 yes 'was copied'
account 10; IMAGE=old run; expect 'image with an older signal-cli' 0 no -
account 11; run; expect 'raised account' 0 no -
account 11; echo '{"version":10}' > "$d/456"; rm -rf "$work/before-run"; cp -a "$d" "$work/before-run"; run; expect 'one raised, one old' 0 yes 'was copied'
account 10; cp -a "$d" "$c"; run; expect 'copy is there' 0 yes -
account 10; mkdir "$c.part"; echo half > "$c.part/x"; run; expect 'half copy' 0 yes 'was copied'
account 10; : > "$c"; run; expect 'empty file instead of a copy' 1 no 'holds no account'; check 'it is left alone' "$([ -f "$c" ] && echo yes)" yes
account 10; mkdir "$c"; run; expect 'empty folder instead of a copy' 1 no 'holds no account'
account 10; mkdir "$c"; : > "$c/123"; echo '{}' > "$c/accounts.json"; run; expect 'copy with an empty account file' 1 no 'holds no account'
account 10; ln -s nowhere "$c"; run; expect 'broken link instead of a copy' 1 no 'holds no account'
account 10; chmod 100 "$d"; run; expect 'folder that cannot be listed' 1 no 'cannot be read'
account 10; mv "$d/123" "$d/+15550000009"; rm -rf "$work/before-run"; cp -a "$d" "$work/before-run"; chmod 000 "$d/+15550000009"; run; expect 'unreadable file named like a number' 1 no 'cannot be read'
account 10; chmod 555 "$r"; run; expect 'volume not writable' 1 no 'writing the copy failed'
printf '#!/bin/sh\necho h; echo "x 1 1 500 1 /"\n' > "$work/stub/df"; chmod 755 "$work/stub/df"; account 10; STUB=$work/stub run; expect 'too little room' 1 no 'KB are needed'
rm "$work/stub/df"; printf '#!/bin/sh\nexit 1\n' > "$work/stub/cp"; chmod 755 "$work/stub/cp"; account 10; STUB=$work/stub run; expect 'copying fails' 1 no 'writing the copy failed'
account 10; echo port > "$r/jsonrpc2.yml"; chmod 400 "$r/jsonrpc2.yml"; run; expect 'file of the older image' 0 yes 'was copied'; check 'it is removed' "$([ -e "$r/jsonrpc2.yml" ] || echo yes)" yes
echo > "$work/entrypoint.sh"; account 10; echo port > "$r/jsonrpc2.yml"; chmod 400 "$r/jsonrpc2.yml"; ENTRYPOINT=entrypoint.sh IMAGE=old run; expect 'image that starts as root' 1 no 'Remove chat.signal.image from your values, or set it to the full name of an image from 0.102 on'
check 'its file is left alone' "$([ -e "$r/jsonrpc2.yml" ] && echo yes)" yes
rm -rf "$r"; mkdir "$r"; run; check 'no account yet' "$code ${out:-silent}" '0 silent'
mkdir "$d"; echo '{"accounts":[]}' > "$d/accounts.json"; run; check 'folder without an account' "$code ${out:-silent}" '0 silent'
finish
