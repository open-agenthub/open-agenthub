# Keeping the agent runtimes current

## Why the image is the update unit

A session cannot update its own agent CLI. `AgentPodSpecFactory` gives every non-root
session `ReadOnlyRootFilesystem = true` and runs it as uid 1000, while the CLIs live in
`/usr/local/lib/node_modules`. A self-update would have to write there, so it fails by
construction — not for want of a permission that could be granted, but because the
read-only root filesystem is the point. Cursor is the exception: its updater installs into `~/.local`, which a session can write to (see below).

Self-update prompts are unsafe in a managed PTY: the Workspace can hide the terminal picker,
then the Enter that submits a message confirms an update and ends the agent process. Disable
the CLI's updater rather than relying on the read-only filesystem to make installation fail.
A new image remains the update mechanism; explicit user-run update commands
are outside this automatic-startup policy.

## Disabling in-session updates

Verified against the shipped packages on 2026-10-17:

| Agent | Inspected version | Runtime control |
|---|---|---|
| Codex | 0.160.0; smoke re-run on 0.165.0 (2026-10-29) | `check_for_update_on_startup = false` in read-only `/etc/codex/requirements.toml` |
| Claude Code | 2.1.287 | Entry point exports `DISABLE_AUTOUPDATER=1` |
| Cursor | 2026.12.29-c9d2c23 | `channel: "static"` in the CLI's configuration, for every start; the driver also passes `--disable-auto-update` |
| OpenClaw | 2026.7.1-2 | Entry point exports `OPENCLAW_NO_AUTO_UPDATE=1`; after restore, `update-policy.js` writes `update.checkOnStart=false` and `update.auto.enabled=false` |
| OpenCode | 1.19.6 | `OPENCODE_DISABLE_AUTOUPDATE=1` from the entrypoint. The managed `autoupdate: false` no longer stops the offer of OpenCode 2 on the home screen |

**Codex:** the tagged [update checker](https://github.com/openai/codex/blob/rust-v0.160.0/codex-rs/tui/src/updates.rs)
returns before both discovery and popup presentation when the setting is false. Discovery
fetches the GitHub release, then checks that npm has matching ready metadata; the result goes
into `$CODEX_HOME/version.json`. A later launch reads that cache to show the picker. Removing
only the cache is therefore insufficient. Setting the key only in writable user config was
also rejected: the pinned [requirements schema](https://github.com/openai/codex/blob/rust-v0.160.0/codex-rs/config/src/config_requirements.rs)
supports this exact key, and requirements override user, project and command-line opt-ins.
No new CLI flag or popup-detection heuristic is needed.

The real-CLI proof is [codex-update-smoke.js](../agent-runtime/session-agent/fixtures/codex-update-smoke.js).
It uses an ephemeral CA and a loopback CONNECT proxy serving only fake release/npm metadata
for version `99.0.0`, a disposable home, and the real npm-installed binary. All other proxy
destinations fail. `proot` maps a scratch policy onto `/etc/codex/requirements.toml` without
altering the host's policy. Run with Node, openssl, proot, and a built node-pty module:

```bash
npm install --prefix /tmp/codex-update-cli @openai/codex@0.160.0
CODEX_BIN=/tmp/codex-update-cli/node_modules/.bin/codex \
PROOT_BIN=/absolute/path/to/proot \
node agent-runtime/session-agent/fixtures/codex-update-smoke.js
```

The first launch must fetch both fake endpoints and cache `99.0.0`; the second must show
`Update now (runs npm install -g @openai/codex)`. With the managed setting, the same cache
must produce no picker even with user config and `-c check_for_update_on_startup=true`.
With an empty cache, it must also make zero updater requests and reach the composer.
The fixture kills its owned process groups and removes its home and certificates.

**Claude Code:** the pinned native package's updater-disable resolver checks
`DISABLE_AUTOUPDATER` before the legacy `autoUpdates` preference. The entrypoint sets it
after common startup so restored preferences cannot enable background installation.
This does not prohibit an explicitly requested `claude update`.

**Cursor:** two seconds after its interface starts, the CLI asks for its newest version and installs it into
`~/.local/share/cursor-agent`, with links in `~/.local/bin`. So the read-only root does not stop it. Measured with 2026.10.22 and a stand-in
service: an `agent` typed by hand installed 2026.12.29, about 500 MB, into the home folder. The agent itself was not affected, because the
driver passes the hidden option `--disable-auto-update`. `channel: "static"` in `cli-config.json`, which the entrypoint writes at every start, turns the
updater off for both, and `agent update` then says that it skips the check. `tests/CursorUpdateProof` repeats this. *Rejected: only the option*, because
it does not reach a CLI that somebody starts in the shell.

**OpenClaw:** the shipped `dist/update-startup-*.js` has independent hint and auto-install
gates: `update.checkOnStart` and `update.auto.enabled` plus `OPENCLAW_NO_AUTO_UPDATE`.
Disabling just auto-install leaves startup hints enabled. AgentHub currently uses local
agent/TUI commands rather than a managed gateway, but it disables both gates for a gateway
started in the session too. The pinned CLI validates the generated config; the rewrite
preserves unrelated fields and replaces restored opt-ins on every pod start.

**OpenCode:** with `OPENCODE_DISABLE_AUTOUPDATE` the interface never looks for a version. Since 1.19 it installs nothing by itself, but without
the variable its home screen offers OpenCode 2, also with the managed `autoupdate: false`: for this check it reads only the person's
configuration. Measured with 1.19.6. `/update`, typed by a person, still works as far as the image lets it: on the read-only root it ends with
"Upgrade failed for npm" and the version stays. In a session that runs as root it can replace OpenCode 1 by OpenCode 2. Tried with 2.7.0:
it does not load the policy plugin ("configured plugin path must be a directory"), and the managed `enabled_providers: []` leaves it without a model, so
nothing runs unasked, but the session only stands still. The driver therefore asks for the version before every start, which takes 0.3 seconds, and ends
with a message when it is not the image's. The Workspace does not suggest the command. *Rejected: only taking the command away*, because OpenCode has no setting for that.

The Codex fake-service proof exercises the actual updater. The other agents were checked
through their shipped code, real CLI option/version or config validation, and affected
runtime tests; their update services and authenticated background installs were not run.
The Workspace composer readiness guard belongs to #112's Workspace owner and is separate
from these runtime changes.

## How the pins work

Each runtime Dockerfile declares its versions as build args and verifies after install:

```dockerfile
ARG CLAUDE_CODE_VERSION=2.1.283
ENV CLAUDE_CODE_VERSION=${CLAUDE_CODE_VERSION}
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \
 && claude --version 2>&1 | grep -Fq "$CLAUDE_CODE_VERSION"
```

The `ENV` makes the shipped version visible from inside a running session, which is what
an update notification in the UI would compare against.

**Cursor** is not an npm package. Its installer script always takes the newest build, but the address it downloads from holds the version, so the
Dockerfile fetches that package itself and checks it against a checksum for each architecture.

- *The checksums stand in the Dockerfile* because Cursor publishes them for recent builds only. They are taken from Cursor's own server, so they
  show that a build is still the one we tested, not that it was good on the first day.
- *Old builds stay available so far:* on 2027-01-01 all four older builds named in this repository, back to 2026-07-23, could be downloaded for both
  architectures. Cursor promises nothing. If one disappears, the image build stops with an HTTP error, and published images keep working. The way out is a
  newer version. *Rejected for now: a mirror of our own*, which would have to be kept and licensed.
- *Not known:* whether Cursor's service refuses an old CLI at some point.

Before raising `CURSOR_AGENT_VERSION`, take the three lines from `agent-runtime/cursor/latest.sh` and run with the new CLI:

1. `tests/CursorUpdateProof`: it does not update itself.
2. `tests/CursorToolsProof`: our built-in MCP servers are found and ready.
3. `tests/CursorProjectMcpProof`: a project's MCP file is read as `cursor/project-mcp.js` expects.
4. `tests/CursorPermissionsProof`: only the session's own list allows something ([cursor-permissions.md](cursor-permissions.md)).
5. With an account, if somebody has one at hand: sign in, one answer, resume, and the list of models. Say in the pull request if that was not done.

**OpenClaw, OpenCode and Cursor are held back:** the nightly job looks for newer versions of them but does not apply them. It keeps one open issue,
"Newer agent CLI versions to check by hand", with what is newer, and closes it when everything is in use. *Rejected: only a line in the pull request
of the other agents*, as before. On most nights there is none, and the line was lost without a word.

**OpenClaw is deliberately held back.** `sync-auth-profiles.js` reads the agent's
auth-profile store directly, and its layout is documented per version in the Dockerfile.

### OpenClaw dependency pins (#727)

A held-back CLI also holds back its libraries. At 2026.7.1-2 the OpenClaw tree carried
2 critical and 46 high Trivy findings (tar, undici, ws, the MCP SDK, express's body-parser and
proxy-addr, cross-spawn, fast-uri, brace-expansion, ip-address). `openclaw/dependency-pins.json`
raises each of them inside the installed package, within its major version, and
`openclaw/pin-dependencies.js` applies the pins and then checks every installed copy, so a pin
that npm silently did not apply fails the build. That leaves 18 high, all tar below 8.

Alternatives that were measured and rejected:

- **Bumping OpenClaw.** 2026.11.34 scans at 49 high and 2026.12.18 at 50: both depend on
  `npm@12.2.1` with its own tar 7.5.22 and undici 6, and 2026.12.18 adds Go binaries for six
  platforms whose standard library is flagged. The bump would replace the findings, not remove
  them, and would still need the auth-store verification above.
- **`overrides` in a wrapper project.** OpenClaw ships an `npm-shrinkwrap.json`, and npm does
  not apply a consumer's overrides to a shrinkwrapped subtree. Inside the package directory
  that shrinkwrap is the root lockfile, which is why the pins are written there.
- **tar 8.** It is a rewrite: `openclaw backup create` fails with `entry.resume is not a
  function`. tar is pinned at 7.5.21 rather than the newest 7.5.24 because 7.5.22 added the
  zstd detection that four further advisories are about; 7.5.21 scans at 18 high, 7.5.24 at 21.

The pins also cover the medium findings where a fix exists in a version the dependents accept.
`@hono/node-server` is the one pin across a major: the MCP SDK declares `^1.19.9 || ^2.0.5`, and
the 1.x line has no fix. Older versions outside an advisory's range were measured too and are
worse: glob 13.0.4 and `@hono/node-server` 1.19.9 each carry other advisories.

Seven medium findings remain because their only fix is a major that a dependent excludes:

| Package | Fixed in | Held by | Why it stays |
|---|---|---|---|
| css-what 6.2.2 (3) | 8.1.0 | css-select 5 (`^6.1.0`), via linkedom | Stack exhaustion or rule escape from untrusted *selectors*; linkedom serves only the web-readability extension, which runs Readability's fixed selectors over a fetched page. |
| minimatch 10.2.5 (2) | 11.0.1 / 11.0.8 | OpenClaw's exact pin, glob 13 (`^10.2.2`) | CPU exhaustion from a crafted pattern, and `escape()` mismatches; patterns come from the session's own config and tools. |
| glob 13.0.7 | 14.0.6 | OpenClaw's exact pin | CPU exhaustion from untrusted *ignore* patterns. |
| tar 7.5.21 | 8.0.0 | OpenClaw's backup and archive code | tar 8 breaks `openclaw backup create` (above). |

Every one of them is reachable only from input the session itself controls, so it gives an agent
nothing it could not do in its own pod. They close with the next verified OpenClaw bump.

The web reader uses domutils through linkedom. Both css-select 5 and htmlparser2 10
request version 3. The image pins 4.1.0 inside OpenClaw because waiting for a CLI
update can leave the same older nested copy. Compare text and Markdown output with
the [reader proof](../tests/OpenClawDependencyPinsProof/README.md) and check a real
`web_fetch` turn. Both versions ship the same BSD-2-Clause notice in `LICENSE`.
Before applying the override, the build checks that every installed copy is still
3.2.2. If a new tree already supplies a fixed version, remove the pin. If only some
copies are fixed, reassess the nested dependency separately to avoid a downgrade.

The pins name the OpenClaw version they were checked against. A bump fails the image build
until `dependency-pins.json` is rechecked: scan the new tree (`npm install -g --prefix <dir>
openclaw@<version>`, then `trivy rootfs` on the package), drop pins the release already meets,
and rerun `tests/OpenClawBuiltinMcpProof` and `openclaw backup create --verify`.

### glob in the agent images (#977)

npm 11.21.3 and 12.2.3 both bundle glob 13.0.6. All five agent images keep npm.
OpenClaw also pins a separate glob 13.0.7. Wait for compatible upstream releases
with glob 15.0.5 or later, or a backport. Replacing npm internals and overriding
OpenClaw across two major versions would put both outside their tested ranges.
Recheck both copies when updating the images.

### npm's own libraries (#899)

npm brings its own copies of its libraries, and the `node` base image brings npm. Their findings, most of them in
`tar` 7.5.22, are in every image with npm. No npm release has the fix (11.21.3 and 12.2.3 were checked).

- **The browser image** needs npm only while it is built, so it is removed there.
- **The five agent images keep it as it is.** Agents install packages, and MCP servers are often started with `npx`.
  *Rejected: replacing the bundled `tar` by version 8.* `npm install` and `npm pack` then fail. *Rejected: a later 7.x.*
  It closes one finding of the 22 high ones.
- **What closes it:** an npm release with `tar` 8.2.1 or later (npm/pacote#561). Then install that npm in the
  five images, with an exact version, and take the entries off the list.

OpenClaw contains search tools that would download `fd` and `ripgrep` when they are not installed. Sessions do not
use them: with 2026.7.1-2, neither `openclaw agent --local` nor `openclaw tui --local` offers them to the model or downloads
anything, also not at start-up. Check this again with a new version. *Rejected: installing both from the
distribution as a precaution.* Its `fd` 8.6 lacks an option OpenClaw uses (`--no-require-git`, from 8.7).

**OpenCode is held back for the same kind of reason.** Its approval gate is a plugin hooked into
`tool.execute.before`, and the credential watcher reads `auth.json` in the 1.18.x layout. A newer
CLI that still installs and prints its version proves neither. Before raising
`OPENCODE_VERSION`, check nine things against the new release. `tests/OpenCodeGateProof` checks 9 and most of 1, 2, 4, 5, 7 and 8 in a few
minutes, `tests/McpNamesProof` the rest of 2. Compare the sources of both tags as well (`git diff <old> <new> -- packages/opencode/src
packages/core/src packages/tui/src`): `opencode/config-files.mjs` and `permission-rules.mjs` repeat OpenCode's own file order and rules.

1. **The gate still fires and still blocks.** Run `opencode run` against a fake OpenAI-compatible
   endpoint that answers with one `bash` tool call, with the managed config pointing at
   `policy-plugin.mjs` and a fake callback answering `/agent-policy` with `deny`. The call
   must fail with "Blocked by the session policy." and the turn must still finish. In 1.18.x the
   `permission.ask` hook is declared but never called, so do not switch the plugin to it
   without first proving that it fires.
2. **MCP tool names are still `<server>_<tool>`.** The gate maps them to `mcp__server__tool`. If
   the separator changes, the MCP sharing policy stops matching.
3. **`auth.json` still maps provider ids to `{ type: "api" | "oauth" | "wellknown", … }`.**
   `ProviderCredentialValidator` and `opencode/auth-watcher.js` both pin that shape.
   The account identity (`ProviderAccountIdentityReader.FromOpenCode`) also reads the api `key`
   and the oauth `accountId` from it.
4. **`session.idle` still reaches the plugin, and the plugin client still lists messages.** The
   chat relay (`opencode/turn-notify.mjs`) depends on both and on `parentID` marking subagent
   sessions. In an interactive `opencode run` with a fake `/notify`, exactly one `question`
   must arrive with the final text, also when the model ran a `task` subagent.
5. **A Go limit still arrives as a retry status with its sentence.** Have the fake endpoint answer
   429 with `retry-after` and a body naming `GoUsageLimitError` (and once `FreeUsageLimitError`).
   `opencode/limit-notice.mjs` waits for `session.status` with `type: "retry"` and the reasons
   `account_rate_limit` / `free_tier_limit`, and the OpenCode `limitPatterns` in
   `opencode/driver.js` match the sentence: `… usage limit reached. It will reset in …` and
   `Free usage exceeded, subscribe to Go`. Read the new binary for both, as
   `docs/account-limits.md` describes; a reworded notice is a limit nobody detects.
6. **The built-in npm installer still reads `etc/npmrc` next to the binary, and a start stays
   small.** The image build checks the first and stops when it is no longer true. The second needs
   `tests/OpenCodeInstallProof`: memory and time until the first model request, with an
   `.opencode` folder in the repository. See "OpenCode installs in a repository (#1034)" below.
7. **The tools stay off until the plugin has loaded.** The managed config starts OpenCode with
   `enabled_providers: []`, and the plugin's `config` hook takes that back
   (`opencode/provider-list.mjs`). With the real plugin a turn runs, a call the hub denies is
   refused, and `opencode auth login` and `opencode models` still list providers. With a plugin file
   that throws in its first line there must be no model request at all, also when the
   repository's `opencode.json` allows `bash` for the `build` agent. The hook reads the person's and
   the repository's own `enabled_providers` again, in OpenCode's file order: compare it with
   `opencode debug config`, started without the managed config. *Rejected: a managed `permission: "deny"` that the
   plugin takes back.* An agent definition's permissions are applied after it and win. *Not
   covered:* a list that comes from an organisation's remote configuration is not read again, and a
   `{env:…}` placeholder whose value only that configuration supplies is empty.
8. **A `deny` of the person or the repository holds, and `ask` does not ask twice.** The same hook
   puts `"*": "allow"` in front of the rules from `opencode.json` (`opencode/permission-rules.mjs`),
   because the last matching rule wins. With `bash: "deny"` the command must not run although the hub
   allows it; with `bash: "ask"` it must run after the hub's answer alone. Such a `deny` is a
   convenience: a repository's file comes after the person's and can allow the tool again. The boundary
   is the hub's rules. *Rejected: `permission: "allow"` in the managed config.* It comes last and undoes every
   `deny`.
9. **The task of an unattended run reaches the model exactly as written.** `opencode/run-task.sh` hands it over on
   standard input. As an argument, `opencode run` puts a text with a space in quotation marks and escapes those
   inside it, and an argument that is a number ends the program: a task "42" never started (#1080). *Rejected:
   splitting the task at its spaces,* which avoids the marks, but every number in it is then an argument of its own
   and "fix 3 bugs" crashes. *Rejected: a file or a here-document.* Both can leave the task on a disk. The Linux
   limit for a task stays 128 KiB, because the hub hands it to the pod in one variable.

The image also chooses the OpenCode binary itself rather than leaving it to the package's
`postinstall`. That script probes the *build* machine for AVX2. On a runner that has AVX2 it
installs a binary that dies with an illegal instruction on any node that lacks it. amd64 therefore
always gets the `baseline` build.

The nightly job runs the **smoke tests**, not just the build, because a newer CLI that
installs cleanly can still have dropped a guarantee AgentHub relies on — and only the
smoke tests would notice.

Two things about `fixtures/codex-policy-hook-smoke.js`, which pins the PreToolUse deny
contract by driving the real CLI against a fake model endpoint. Both bit during the
0.144.5 → 0.157.1 bump and will bite again:

- Codex renamed its shell tool from `shell_command` to `exec_command`, and its argument
  from `command` to `cmd`. The hook payload still normalises this to tool `Bash` with
  `input.command` — that normalisation is the contract, and it survived the rename.
- Codex now prefers a WebSocket transport for `/v1/responses`. The fixture's server only
  speaks HTTP, and the failed upgrade consumed the first canned response before the
  fallback engaged, so no tool call ever reached the hook. The fixture pins the endpoint
  to a provider with `supports_websockets = false`.

Both looked exactly like "the policy hook stopped firing". If this smoke test fails after
a bump, check the advertised tool names and the transport before concluding that
enforcement broke.

Codex 0.180.0 made automatic approval review the default for eligible `workspace-write` sessions
(its release notes, #68884). It does not reach AgentHub sessions: the driver starts Codex with
`danger-full-access`, and the TUI with approval policy `never`, so the managed PreToolUse hook is the
only approver. `tests/CodexInteractivePermissionsProof` gives the same twelve results on 0.179.0 and
0.180.0. Moving the driver to `workspace-write` would need a pinned reviewer first, or Codex could
answer approvals that belong to a person.

`fixtures/codex-turn-notify-smoke.js` pins the second managed-hook contract the same way:
the `Stop` hook's `last_assistant_message` and `transcript_path` fields, the hook process
inheriting `AGENTHUB_*`, and silence in exec mode. It is what opens a Codex session's chat
thread (`docs/chat-relay.md`), so a bump that renames either field turns every Codex
session invisible in Slack/Telegram/Signal without any other symptom.

`fixtures/codex-fleet-turn-smoke.js` pins the third: `UserPromptSubmit` reaching the managed
hook, and a `Stop` hook's `{"decision":"block","reason"}` becoming the model's next input. That
is how a plain fleet message reaches a busy Codex agent (`docs/priority-messages.md`); if a bump
breaks it, messages silently wait for `agent_inbox` again.

`common/reminder-turn.js` lists the kinds of transcript rows that carry no input, for Claude Code and
Codex, and counts every other kind as input (`docs/chat-relay.md`). At every bump of either, compare the
lists with a real transcript of the new version (`tests/ReminderTurnProof`). A kind that is missing
sends a message too many. A kind that now carries input must leave the list, or an answer gets lost.

OpenCode's half has no smoke test: `opencode/next-turn.mjs` relies on `session.idle` reaching the
plugin, on `client.session.promptAsync`, and on an assistant message that ended on its own
carrying `time.completed` (an interrupted one has no completion time when `session.idle` fires on
1.18.35). After a bump, rerun the OpenCode scenarios of the `fleet-delivery-real-cli-rig` skill.

### Custom model endpoints

Sessions on a self-hosted server (`docs/custom-model-endpoints.md`) depend on configuration
names each CLI may rename in a bump. Each one was checked against the pinned version, and none
of them is covered by a smoke test against a real server:

- **Claude Code** (2.1.287): `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_MODEL`, the
  `ANTHROPIC_DEFAULT_*_MODEL` tiers, `API_TIMEOUT_MS` and `CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS`.
- **Codex** (0.165.0): `[model_providers.<id>]` with `base_url`, `wire_api = "responses"`, `env_key`
  and `stream_idle_timeout_ms`. 0.165.0 refuses `wire_api = "chat"` at config load, and a 2 s
  `stream_idle_timeout_ms` still ends a stalled stream after about 2 s, as in 0.160.0.
- **OpenCode** (1.18.35): a `provider` block with `npm: "@ai-sdk/openai-compatible"` (bundled with
  the CLI) and `options.baseURL` / `apiKey` / `headerTimeout`.

After a bump, check these names in the new version. A rename does not fail any unit test. It
shows up as a session that silently talks to the provider's default endpoint, or that waits on
the old 5-minute timeout.

### Slash command lists

Each runtime's `slash-commands.js` records the built-in commands of its pinned CLI for the
Workspace composer's completion (`docs/slash-commands.md`), read off the CLI's own "/" menu in a
PTY. After a bump, read the menu of the new version the same way and update the list and the
`cli` label. A stale list fails nothing: a removed command is still offered and the CLI answers it
as unknown, a new one is missing from the completion but still runs when typed.

The list also says what a command leaves in the prompt (#1210, `docs/chat-relay.md`). A reply from a chat is typed after
a command of the list, but not after one marked `fillsPrompt`, and never after an unknown one. A missing mark lets the
reply join the text that the command left there, and nothing fails. After a bump send every command of the list to the
new version, also choose something in the menus that can put text there (rewind, skills), and set the marks. The
`page` scenario of the skill `hub-pod-cli-text-rig` does it in about half an hour. A test fails when a list changes, and
names this step.

### Model list probes

Each runtime's `model-catalog.js` asks the pinned CLI for the account's models
(`docs/design/model-discovery.md`): Claude's SDK `initialize`, Codex's app-server `model/list`
and its "failed to refresh available models" stderr line, Cursor's `agent models` text, OpenCode's
`models --verbose`. After a bump run `tests/ModelDiscoveryProof` against the new version. A changed
answer shows up as an `error` catalog, never as a wrong list, and the picker stays free text; a
Claude bump must also keep the probe from running the session's hooks (the proof's control).

## The nightly job

[`update-agent-runtimes.yml`](../.github/workflows/update-agent-runtimes.yml) runs at
04:00 UTC and on demand. It resolves the newest version of each CLI plus `gh` and `glab`,
rewrites the `ARG` lines, **builds and smoke-tests every changed runtime**, and
opens/updates a single PR on `chore/agent-runtime-versions`.

That verification step is the part that matters: it turns a stale pin into a failed nightly
job instead of a failed release build, and a silently dropped guarantee (the Codex hook
above) into a failed bump instead of a merged regression.

Because PRs opened with `GITHUB_TOKEN` do not trigger other workflows, that PR shows no
image-build check of its own — the job's own build is the evidence. Merging runs the real
build on `main`.

Opening that PR needs the repository setting *Allow GitHub Actions to create and approve pull
requests* (Settings → Actions → General → Workflow permissions). Without it the job pushes the
verified branch, reports the refused create as an error and fails. It used to fall back to
`gh pr edit chore/agent-runtime-versions`, which also matches a merged PR: from 2026-10-03 on,
every green run rewrote the description of the long-merged #47, opened nothing and reported
success, so the pins stayed at 2.1.287 / 0.160.0 unnoticed (#340). Only an open PR on the
branch is updated now.

The Claude image build also runs `claude plugin test` on the fleet mod with the bumped CLI, so
a mods-API change fails the bump. Claude Code 2.1.292 began failing a test whose own stand-in
hook returns a result the engine refuses. The mod's test had refused a prompt with `{ deny }`,
which `prompt.submit` does not have; its results are `{ text }` or `{ drop }`. That test had
been passing for the wrong reason (#340, `docs/priority-messages.md`).

## Scanning

| What | Where | Blocking |
|---|---|---|
| Image CVEs (OS + language, HIGH/CRITICAL, fixed only) | Trivy in `build-images.yml` | no — reports to the Security tab |
| Code (C#, JS/TS), `security-and-quality` queries | `codeql.yml`, plus weekly | no |
| Dependency updates (NuGet, npm, Actions, base images) | `dependabot.yml`, weekly | n/a |

Trivy is non-blocking on purpose: base images routinely carry an unfixed CVE, and a gate
there stops unrelated deploys. Set `exit-code: 1` in the scan step to make it a gate.

## Account-email disclosure after 2.1.317

The native privacy plugin can ask after PreToolUse has allowed a tool. Leaving that second
approval unanswered stalls an autoApprove terminal session. Treating autoApprove as consent
to disclose the owner's account email was rejected: permission to work unattended does not
authorize publishing an identity. Disabling the native plugin or denying every native
PermissionRequest would also change unrelated interactive approvals.

Up to 1.37.0 a dedicated PermissionRequest hook mirrored the plugin's account-email predicate
and declined in unattended sessions, while interactive sessions kept the native question.

### The check moved into PreToolUse (#717, 1.37.1)

Claude Code 2.1.320 narrowed the plugin: it no longer asks, and refuses only a command that uses
the account or git address as a client's identity (a User-Agent, a `From` header). Measured on
2.1.355 with the real CLI: `curl --data email=<address>`, the address in a URL query and in a
path, percent encoded or not, all ran with no prompt, in an allow-listed interactive session, with
autoApprove and in an autonomous run. The PermissionRequest hook never fired, so the guarantee
above had silently gone.

`pretooluse-hook.sh` now applies the earlier predicate (`claude/hooks/account-email.mjs`: the
address, also percent encoded, in a web tool or a network-capable shell command) before any allow
rule and before the plugin. Autonomous sessions and the live autoApprove flag get a deny whose
reason tells the agent to ask the user, without the address. An interactive session files an
AgentHub approval with the address redacted; the backend keys it as `<tool> (account email)`, so
an earlier "always" for Bash does not cover it and "always" on it does not allow every later Bash
command. A PreToolUse decision overrides `--allowedTools`, so an allow-listed Bash still waits.
The plugin's own refusal stays in place behind it. The PermissionRequest hook was removed:
unattended sessions are refused in PreToolUse before the plugin runs. On a custom image that
still has Claude Code 2.1.319 or older, an interactive approval is followed by the CLI's own
question, measured with this proof.

Rejected: adopting the CLI's narrower check. It would have kept the bump a version change, but a
plain request body is the common way to send an address, and the website promises that
unattended sessions do not send it. Also rejected: refusing in interactive sessions too; a person
who is there can decide, and the CLI no longer asks them.

The authenticated callback receives only the tool name, the redacted input and
`kind=account-email`; no address is added to any log. The backend reads the live mode and flag;
if it is unreachable, the mode and flag the pod started with still refuse. Every bump must run the
real synthetic-identity [privacy contract](../tests/AccountEmailPrivacyProof/README.md), in
addition to the unit suite. A detected mismatch must be reviewed before shipping the new pin.

### OpenCode config dependencies (#623)

Even without a project plugin, 1.18.35 starts an npm install of the plugin SDK in
both writable config roots, `~/.config/opencode` and `~/.opencode`. A prompt after
a picker change can stall while that install retries. The image proof runs the
same setup as the entrypoint. Increasing the wait would still leave sessions
dependent on registry availability.

Use a directory-local `.npmrc` in each root. On a cold cache the CLI logs a
background install warning and continues. The managed policy plugin imports
local modules and needs no SDK. Bundling that dependency tree would add an
unused copy to the image. A process-wide offline setting would also break npm
in the workspace. Keep existing settings on restore and leave project config,
the model catalogue and account refresh alone. Recheck both the picker and a
denied tool call when updating the CLI.

### OpenCode installs in a repository (#1034)

OpenCode does the same for every `.opencode` folder of a repository: it runs npm's installer
inside its own process and adds its plugin SDK, and the start waits for it. The packages arrive
quickly. What grew was npm's security audit afterwards: with 1.18.35 and one agent file in
`.opencode`, the process passed 3 GB within 11 to 35 seconds and was stopped there, in 4 of 4 runs,
before the first model request. A session with the default limit of 4 GiB can end that way.

`opencode/installer.npmrc` turns this audit off. Nothing is lost by it: OpenCode never shows its
result. The Dockerfile puts the file at `etc/npmrc` in OpenCode's package folder, because the
installer takes the folder above its own binary as npm's prefix and reads the global configuration
there. npm in the workspace has a different prefix and still audits. It is also the
configuration with the lowest priority, so registries and tokens of the person or the repository
still count. So does `audit=true` in a repository, and with that a start can still run out of memory.
In a repository npm reads the `.npmrc` of its project root. That is `.opencode`, unless only the
repository's root has a `package.json`; then it is the root.

The same file limits how long the start waits for a registry that does not answer. npm's own
values suit a build, not somebody waiting for a prompt:

| Until the first model request | npm's values | with the limits |
|---|---|---|
| connection refused | 71 s | 2 s |
| packets dropped | more than 90 s | 32 s |
| packets dropped, `.opencode` with its own `package.json` | more than 90 s | 63 s |

The 15 seconds count silence, not the whole download: a download of 25 seconds and a registry that
takes 10 seconds for every answer both still work. The price is a registry that needs longer for
one answer. After two tries its plugin is missing in that session, and only OpenCode's log says so.
Whoever needs more sets `fetch-timeout` in their own `.npmrc`.

The image build runs `opencode/installer-check.mjs`. It points that one file at a registry of its
own for a moment and fails when the installer does not ask there, does not finish, or still sends the audit.

*Rejected:* `offline=true`, as in the two config roots, because a repository's plugins would no longer
load. `npm_config_audit` as a variable, because every npm command of the agent would inherit it.
Writing an `.npmrc` into the repository, because it would show up as a change. Fewer connections and
Bun's small heap, because neither helped.

The gt 2.3.0 pin updates the linked networking library and standard library.
Updating the base image alone leaves those dependencies inside the executable.
Verify both architecture archives against the published checksums on every bump.
