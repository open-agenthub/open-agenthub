# Remote MCP server

AgentHub can expose its own sessions over [MCP](https://modelcontextprotocol.io), so an AI
client drives them **as a signed-in user** rather than with a shared secret. It is served at
`<public_url>/mcp` over Streamable HTTP and protected by an OAuth 2.1 authorization server that
AgentHub runs itself and that federates the login to the instance's own OIDC provider.

There is also a stdio server in [`mcp/agenthub`](../mcp/agenthub) that talks to the same
operations using a personal API token. It exposes the same tool names; use it where a local
process is easier than a browser login.

## Enabling it

Off by default, and it fails closed. Set:

```yaml
mcp:
  enabled: true
  # Optional. Empty derives https://<ingress.host>.
  publicUrl: ""
```

The public URL becomes the OAuth issuer and the token audience, so it must be the externally
reachable HTTPS origin — it is taken from configuration rather than from the request host,
because a forwarded `Host` header must not be able to mint tokens for an issuer we do not own.

Without it, `/mcp` answers `503 MCP endpoint disabled` instead of accepting connections. That
is deliberate: an unauthenticated open endpoint would let a client *appear* connected while
every tool call failed.

## Default-off decision

Keep `mcp.enabled: false`. Enabling it by default was considered because OAuth requires PKCE,
resource-bound tokens and consent, but it also exposes anonymous dynamic registration and an
additional authorization server on every upgraded instance. The missing-OIDC case does **not**
fail closed by itself: API-key mode requires the key on the consent screen, while explicit
insecure development mode skips login and can issue a token for `dev`. Only an unconfigured
public URL disables the endpoint. Operators must choose this exposure, configure HTTPS and,
with OIDC, allow the callback URI before connecting clients.

The Settings setup uses the configured issuer's resource URL from `/api/config`, rather than
constructing it from the browser's host. That avoids copying an internal proxy address that
does not match the token audience. The disabled hint appears only to administrators. The
HTTP instructions come first because browser login avoids distributing personal tokens and
requires no repository clone; stdio remains the alternative for a local process.

## Connecting a client

Clients register themselves through OAuth 2.0 Dynamic Client Registration (RFC 7591) — there is
nothing to create by hand.

| Endpoint | Purpose |
|---|---|
| `GET <public_url>/.well-known/oauth-protected-resource` | RFC 9728 metadata, also pointed to by the `WWW-Authenticate` header of every `401` on `/mcp` |
| `GET <public_url>/.well-known/oauth-authorization-server` | Discovery document, including the registration endpoint |
| `POST <public_url>/connect/register` | Dynamic client registration (public client, PKCE, no secret) |
| `GET/POST <public_url>/connect/authorize` | Authorization endpoint; redirects to the OIDC login when no MCP session exists |
| `POST <public_url>/connect/token` | Token endpoint (authorization code + refresh token) |

PKCE is mandatory, and access tokens are bound to the resource `<public_url>/mcp` (RFC 8707),
scope `mcp`.

**Claude Code:**

```bash
claude mcp add --transport http agenthub https://agenthub.example.com/mcp
```

**Claude Desktop:** in Settings → Connectors → Add custom connector, name it AgentHub and
paste `https://agenthub.example.com/mcp` as the remote MCP server URL. The connector service
must be able to reach the instance. A remote `url` entry in the local stdio configuration file
is not the same setup.

**Cursor:** add to `~/.cursor/mcp.json` or the project's `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "agenthub": { "url": "https://agenthub.example.com/mcp" }
  }
}
```

Connect in MCP settings and authenticate in the browser. The instance's **Settings → Connect
to AgentHub** supplies these values for your deployment, with copy buttons. No personal API
token is embedded in the snippets.

For Claude Code, run `/mcp` and authenticate — a browser opens, you sign in, and the client stores the
token. Any MCP client with remote/HTTP transport and OAuth support works the same way.

### Prerequisite on the identity provider

The browser login uses a redirect back to `<public_url>/connect/oidc-callback`, so that URI has
to be allowed for the `Oidc:ClientId` client in your IdP (Keycloak: *Clients → agenthub → Valid
redirect URIs*). Without it the login fails at the provider with `invalid_redirect_uri`, before
AgentHub ever sees the request.

`Oidc:ClientSecret` is optional: a public client authenticates with PKCE alone.

### Instances without authentication

Without OIDC, API-key mode asks for the instance key on the consent screen and issues tokens
for its configured owner. Only explicit insecure development mode skips login and issues a
token for `dev`. A production backend refuses to start without OIDC or a configured API key;
absence of OIDC alone does not disable MCP.

## Consent

Registration is anonymous, because a client must exist before anyone signs in. Registering
therefore grants nothing: the first time a client asks to act for a user, that user has to
approve it on a consent screen. Approvals are stored per (client, user), so a legitimate client
asks exactly once and reconnects silently afterwards.

Without this step, anyone could register a client pointing at a redirect URI they control and
obtain a signed-in user's token from a single link click, because the browser already carries a
valid session cookie.

Redirect URIs are restricted to `https`, or `http` on loopback (RFC 8252).

## Tools

The same surface as the stdio server:

| Tool | Purpose |
|---|---|
| `session_create` | Create and start a session (defaults to Interactive); `secretIds` picks its secrets (`docs/session-secrets.md`) |
| `session_get` | Fetch one session by id |
| `session_logs` | Read a session's transcript — what the agent actually printed |
| `session_transcript` | Poll the transcript from a cursor (`offset` → `nextOffset`), with `running` saying when to stop |
| `session_list` | List your sessions, optionally filtered by parent or phase |
| `session_wait` | Poll until a session reaches Succeeded or Failed |
| `session_delete` | Delete a session; does not cascade to children |
| `session_convert` | Continue a finished or paused Autonomous session as an Interactive one, in the same conversation where the runtime can (`docs/session-mode-conversion.md`) |
| `session_take_local` | Continue a Claude Code session on your computer: pauses it (only with `confirm`) and returns a single-use link plus a `curl \| tar` command (`docs/session-transfer.md`) |
| `session_hand_back` | Hand a locally continued session back: a single-use upload link plus the command that packs and uploads the conversation, then resumes the session |
| `agents_list` | Your agents with title, description and phase |
| `agent_send` | Send a message/task to an agent by id or unique title. `priority` pushes it into the running agent's prompt, `interrupt` stops its current work first; the result's `deliveredVia` says `inbox`, `injected` or `mod` (`docs/priority-messages.md`) |
| `credentials_list` | Provider accounts, git PATs (ids, never tokens), stored session secrets (id, name, delivery, never values) and API-key presence a session may use; an account at its usage limit carries `isExhausted` |
| `account_status` | The account a session runs on, whether it is at its usage limit, the session's `accountFailover` setting and the alternatives (`docs/account-limits.md`) |
| `account_switch` | Move a running Subscription session to another stored account; the agent restarts with the other login and resumes |
| `session_share` | Share a session with a user as Viewer (default) or Collaborator — Enterprise |
| `session_unshare` | Revoke a user's access — Enterprise |
| `session_share_link` | Mint a secret link; returns `{url, linkId}`, the url exactly once — Enterprise |
| `session_shares` | Direct grants and links of a session (ids and roles, never link tokens) — Enterprise |

The four sharing tools need an active enterprise licence and answer `license_required` without
one; `session_not_found` covers a session that is not yours, `unknown_recipient` a username that
has never signed in. They exist on this server and on the stdio one, but not on the in-session
server an agent gets — an agent should not widen who can see its own session. Decisions in
`session-sharing-api.md`.

`session_create` takes `credentialId` (an account id from `credentials_list`) and `gitPatIds`
(comma-separated PAT ids; `none` for no token) — the latter as text rather than a declared array,
because a connected client keeps the schema it saw at connect time (`docs/credential-scopes.md`).
A personal API token can be restricted to some of these credentials; the stdio server then lists
and may use only that slice.

`session_logs` is the only way to see what a session did. `kubectl logs` on the pod shows the
entrypoint and the launch command but not the agent's output, which goes to the PTY; and once a
session finishes its pod is gone. The transcript is read from object storage, falling back to
the database copy, so it outlives the pod. It returns the tail by default — a long session's
transcript runs to megabytes, and the part that says how it ended is at the end. Where the
runtime keeps its own conversation file (Claude Code, Codex), the text is that conversation
rendered as `## User` / `## Assistant` / `## Tool: …` / `## Result` sections rather than the
terminal output; sessions without one fall back to the cleaned terminal scrollback
(`docs/transcripts.md`).

`session_create` takes `runAsRoot` for tasks that need tooling the runtime image does not ship
(it has `node` and `npm`, but no `dotnet`, `docker` or `trivy`). It is off by default because a
root session gives up the read-only root filesystem; the pod stays unprivileged either way.

`session_create` also takes `autoDeleteAfter` (`"90m"`, `"12h"`, `"3d"`; 5 minutes to 365 days)
and `autoDeleteFrom` (`lastActivity`, the default, or `start`), after which the session deletes
itself. With `lastActivity` that does not happen while its agent works; `session_get` and `session_list` report the resulting `expiresAt`. The duration is text
with a unit rather than a number of seconds on purpose: a wrong unit is a session gone twelve
minutes instead of twelve hours later, and an unreadable value is an error rather than a session
silently created without its deadline. The in-session `agenthub_sessions` server offers the same
two parameters on its `session_create`. See `docs/session-expiry.md`.

`session_convert {sessionId, uiMode?, autoApprove?, resume?}` is the step after an unattended
run: the agent that started an Autonomous session hands it to a person as an Interactive one.
Claude, Codex, OpenCode and OpenClaw continue the same conversation. Cursor starts a new one in the same
workspace. `autoApprove` is off after conversion unless asked for, because somebody is now there
to answer. The in-pod server has the same tool, limited to the calling session's descendants like
`session_get`. Running or non-Autonomous sessions fail with `session_not_convertible`.

`session_take_local {sessionId, directory, confirm?}` and `session_hand_back {sessionId, directory, resume?}`
move a Claude Code conversation to a workstation and back. This server runs in the hub and cannot
write the caller's `~/.claude`, so both answer with a single-use link valid for 15 minutes and a
bash and a PowerShell command that use it; the agent behind the MCP client can run that command in
its own shell. The stdio server has the same two tools and writes the files itself. A live session
is only paused with `confirm`; without it the answer lists the steps and `confirmationRequired`.
Decisions in `session-transfer.md`.

Every call runs as the user who approved the client, and the session service enforces that
user's ownership exactly as it does for the REST API.

## Operational notes

### Reading files from a workstation

Both MCP transports expose `list_files(sessionId)` and `read_file(sessionId, fileId)`.
They use the same session access checks as the web file API: owners and explicitly shared
viewers/collaborators can read, and inaccessible sessions are reported as missing. Personal
API tokens are accepted only on the remote API, not on the pod's internal callback routes.

The stdio server downloads to `~/.agenthub/files/<sessionId>/<fileId>/download-*/<name>` and
returns `localPath`. Each download gets a new directory to preserve existing local work.
Images up to 20 MiB and text up to 64 KiB are also returned inline; other files remain on disk.
Downloads are bounded to 52 MiB. The HTTP MCP cannot write to a client's disk, so its read tool
returns images up to 20 MiB and text up to 64 KiB inline and directs larger or other files to
the stdio client.

The personal-token endpoints are `GET /api/remote/sessions/{id}/files` and
`GET /api/remote/sessions/{id}/files/{fileId}/content`. Content is streamed through AgentHub
for both pod-backed and object-storage files. It never redirects to an internal storage URL:
a workstation may reach the hub without reaching storage, and the personal token must not
travel to a second host. These endpoints are read-only; they grant no upload or deletion.

Files from another accessible session can be read by supplying that session's id. The pod's
same-project callback access remains a separate surface; importing a transcript does not
copy pod tokens or browser logins to a workstation.

### The name of a person

The access token of the MCP sign-in carries the username as the name, because the hub issues it and keeps no
full name for it. So an MCP request only sets a name where none is stored; it never replaces the one the identity provider
sent with a web sign-in. Otherwise "Jane Doe" becomes "jdoe" in the share picker and in chat messages.

The hub tells the two apart by the authentication scheme that accepted the request. Comparing the name with the
username was the alternative, but with some identity providers the two really are the same.

### OAuth persistence

Registered clients live in Postgres (`mcp_clients`, `mcp_client_approvals`) and are replayed
into the in-memory OpenIddict store at startup. Without that replay, every restart would
invalidate existing registrations and clients would fail their next silent reconnect with
`invalid_client` instead of simply asking the user to sign in again.

The signing and encryption certificates are generated once and kept in Postgres
(`mcp_signing_keys`). Issued tokens therefore survive a restart, and every replica signs with
the same key, so no single-replica restriction applies.

OpenIddict's `AddDevelopment*Certificate` helpers are deliberately not used: they write the
generated certificate into the user's X509 store, which is a path on disk, and the backend
container runs with a read-only root filesystem. The write fails on every request that reaches
an OAuth endpoint — the app starts, then answers `500` on `/healthz` and crashloops. If you see
`CryptographicException: The X509 certificate could not be added to the store`, something has
reintroduced them.
