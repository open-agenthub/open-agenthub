#!/usr/bin/env bash
# Authorize the gh/glab/gt CLIs from the git credential store so agents can push
# and open PRs/MRs with the same tokens git uses. Rewrites the CLI config
# files on every start (tokens are refreshed per session spawn).
#
# Several hosts of one kind are fine: the CLIs keep per-host entries (gh and gt in
# hosts.yml, glab under `hosts:` in config.yml) and pick the host from the git
# remote of the repository they run in. Outside a repository glab falls back to
# GITLAB_HOST, then the top-level `host:` key, then the public instance — so
# `host:` is set to the first GitLab host in the store (OAuth lines come first),
# or a user whose only GitLab is self-hosted would have `glab` talk to a host
# they never named. gh has no equivalent config key (only GH_HOST), so it keeps
# its own default there.
#
# One entry per host: a user with a connected provider and a stored PAT for the
# same host has two store lines for it. A second entry is a duplicate YAML key,
# and the CLIs would then read the first one anyway — so only the first line of
# a host is written, which is also the line git's store helper answers with.
#
# The `oauth2` user is shared by GitLab OAuth tokens and PATs, so it cannot tell
# glab which header to send. glab sends PRIVATE-TOKEN unless the host carries
# `is_oauth2: "true"`, and GitLab rejects an OAuth token there with 401. Every
# token GitLab issues apart from OAuth access tokens carries a `gl…-` prefix
# (glpat-, gldt-, glcbt-, …), so a token without one is marked as OAuth. A PAT
# under an instance's custom prefix gets marked too and still works: GitLab
# accepts a PAT as a Bearer credential. glab never tries to renew a marked host
# here: without `oauth2_refresh_token` it sends the stored token as is, and the
# hub rewrites this file whenever it refreshes the token.
set -euo pipefail

CRED_FILE="${1:-$HOME/.git-credentials}"
[ -f "$CRED_FILE" ] || exit 0

url_decode() { printf '%b' "$(printf '%s' "$1" | sed 's/%\([0-9a-fA-F][0-9a-fA-F]\)/\\x\1/g')"; }

gh_cfg="$HOME/.config/gh/hosts.yml"
glab_cfg="$HOME/.config/glab-cli/config.yml"
gh_written=0
glab_written=0
gh_hosts=' '
glab_hosts=' '
gt_hosts=' '
gt_default=''

while IFS= read -r line; do
  case "$line" in https://*:*@*) ;; *) continue ;; esac
  rest="${line#https://}"
  userinfo="${rest%%@*}"
  host="${rest#*@}"
  user="$(url_decode "${userinfo%%:*}")"
  token="$(url_decode "${userinfo#*:}")"
  [ -n "$host" ] && [ -n "$token" ] || continue
  case "$user" in
    x-access-token) # GitHub-style provider (GitProviderConfig.GitCredUser)
      case "$gh_hosts" in *" $host "*) continue ;; esac
      gh_hosts="$gh_hosts$host "
      if [ "$gh_written" = 0 ]; then
        mkdir -p "${gh_cfg%/*}"
        : > "$gh_cfg"
        chmod 600 "$gh_cfg"
        gh_written=1
      fi
      {
        printf '%s:\n' "$host"
        printf '    oauth_token: %s\n' "$token"
        printf '    git_protocol: https\n'
        printf '    user: x-access-token\n'
        printf '    users:\n'
        printf '        x-access-token:\n'
        printf '            oauth_token: %s\n' "$token"
      } >> "$gh_cfg"
      ;;
    forgejo)
      case "$gt_hosts" in *" $host "*) continue ;; esac
      gt_hosts="$gt_hosts$host "
      if command -v gt >/dev/null; then
        if diagnostic=$(printf '%s\n' "$token" | timeout -k 1s 4s gt auth login --host "https://$host" --with-token --credential-store file --no-input --yes 2>&1 >/dev/null); then
          gt_default="${gt_default:-https://$host}"
        else
          # Classify failures locally because CLI diagnostics may contain secrets.
          case "$?:$diagnostic" in
            124:*|137:*|*"cannot reach"*|*"timeout"*|*"timed out"*) echo "[entrypoint] WARN: gt login timed out or host unreachable" >&2 ;;
            *) echo "[entrypoint] WARN: gt could not authenticate" >&2 ;;
          esac
          unset diagnostic
        fi
      fi
      ;;
    oauth2) # GitLab-style provider
      case "$glab_hosts" in *" $host "*) continue ;; esac
      glab_hosts="$glab_hosts$host "
      if [ "$glab_written" = 0 ]; then
        mkdir -p "${glab_cfg%/*}"
        printf 'git_protocol: https\nhost: %s\nhosts:\n' "$host" > "$glab_cfg"
        chmod 600 "$glab_cfg"
        glab_written=1
      fi
      {
        printf '    %s:\n' "$host"
        printf '        token: %s\n' "$token"
        printf '        api_protocol: https\n'
        printf '        git_protocol: https\n'
        case "$token" in
          gl*-*) ;;
          *) printf '        is_oauth2: "true"\n' ;;
        esac
      } >> "$glab_cfg"
      ;;
  esac
done < "$CRED_FILE"

# gt login keeps the old default even after its credentials are gone. Set only
# this preference, leaving the user's editor, aliases and other settings intact.
if [ -n "$gt_default" ]; then
  timeout -k 1s 4s gt config set default_host "$gt_default" --no-input >/dev/null 2>&1 ||
    echo '[entrypoint] WARN: gt could not set the default host' >&2
fi
