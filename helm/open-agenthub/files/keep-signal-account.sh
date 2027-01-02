#!/bin/sh
# Copies the Signal account once before a newer signal-cli opens it for the first time. signal-cli 0.14.8 and later
# raise the account files, and an older one then refuses them: without this copy a rollback would need a new registration.
# Runs in the Signal image itself. Nothing here may print a path inside the account: older accounts use the number as a name.
set -eu
root="${1:-/home/.local/share/signal-cli}"
opt="${2:-/opt}"
data="$root/data"
copy="$root/data-before-0.14.8"
part="$copy.part"
entrypoint="${3:-/entrypoint.sh}"

fail() {
  echo "The Signal account could not be copied before the update ($1). The service does not start, and the account is unchanged." >&2
  exit 1
}

# An image up to 0.100 starts with this file, as root. It would end in the middle of it with a message that does not name
# the reason. First of all, so that nothing is changed for an image that does not run.
[ ! -e "$entrypoint" ] || {
  echo 'This Signal image starts as root, which the chart no longer allows. Remove chat.signal.image from your values, or set it to the full name of an image from 0.102 on. The account is unchanged.' >&2; exit 1; }

# An image up to 0.100 writes this file as root at every start. A newer one runs as its own user, cannot overwrite it and
# never gets ready. It holds only the port between the two programs of the image, and both write it anew.
config="$root/jsonrpc2.yml"
[ ! -e "$config" ] || [ -w "$config" ] || rm -f "$config" 2>/dev/null || {
  echo 'The file jsonrpc2.yml of an older Signal service cannot be removed. The service does not start.' >&2; exit 1; }

# An image of one's own may hold an older signal-cli, which changes nothing.
version=$(ls "$opt" | sed -n 's/^signal-cli-\([0-9][0-9.]*\)$/\1/p' | head -n 1)
[ -n "$version" ] || { echo 'No signal-cli found in this image, nothing copied.'; exit 0; }
[ "$(printf '%s\n' 0.14.8 "$version" | sort -V | head -n 1)" = 0.14.8 ] || exit 0

# A copy left half by a stopped pod is not one.
rm -rf "$part" 2>/dev/null || fail 'an unfinished copy cannot be removed'
[ -e "$data" ] || exit 0
# A folder that cannot be listed looks empty, and the account in it would be raised without a copy.
{ [ -d "$data" ] && [ -r "$data" ] && [ -x "$data" ]; } || fail 'the folder of the account cannot be read'

old=
for file in "$data"/*; do
  [ -f "$file" ] || continue
  case "$file" in *.json) continue ;; esac
  # The first "version" is the one of the account file. Before version 8 it had another form, which is older as well.
  [ -r "$file" ] || fail 'an account file cannot be read'
  number=$(tr -d ' \n\t' < "$file" | sed -n 's/^{"version":\([0-9]*\),.*/\1/p')
  [ "${number:-0}" -ge 11 ] || old=yes
done
[ -n "$old" ] || exit 0

if [ -e "$copy" ] || [ -L "$copy" ]; then
  # Never overwritten, but it must be one: an empty file or folder in its place would be no way back.
  for file in "$copy"/*; do
    case "$file" in *.json) continue ;; esac
    if [ -f "$file" ] && [ -r "$file" ] && [ -s "$file" ] && [ -s "$copy/accounts.json" ]; then exit 0; fi
  done
  fail 'data-before-0.14.8 is already there but holds no account; move it away'
fi

need=$(du -sk "$data" 2>/dev/null | cut -f1) || fail 'the account cannot be read'
free=$(df -Pk "$root" | awk 'NR==2 {print $4}')
# The new version needs room for its own work too.
[ "$free" -gt $((need + 10240)) ] || fail "the volume has ${free} KB left, $((need + 10240)) KB are needed"
cp -a "$data" "$part" 2>/dev/null || { rm -rf "$part" 2>/dev/null || true; fail 'writing the copy failed'; }
# On the disk before the name says that it is complete.
sync -f "$part" 2>/dev/null || fail 'writing the copy failed'
mv "$part" "$copy" 2>/dev/null || fail 'the copy cannot be renamed'
sync -f "$root" 2>/dev/null || fail 'writing the copy failed'
echo 'The Signal account was copied to data-before-0.14.8 on the same volume before the update.'
