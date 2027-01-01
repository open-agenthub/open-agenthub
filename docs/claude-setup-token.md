# A Claude setup token as an account

`claude setup-token` gives a token that is valid for about a year and belongs to a person's Claude plan. It can be stored as a
Claude account beside sign-ins. A session then runs on it, and the hub never has to renew it.

Measured with Claude Code 2.1.358 and a stand-in provider, always with made-up tokens (`tests/SetupTokenProof`). What the real
provider answers to such a token is not measured there.

## Where the token is

- In the person's provider secret, as an account file of its own form:
  `{"claudeSetupToken":{"token":"…","expiresAt":"YYYY-MM-DD"}}`. Written as a login file it would look like a sign-in without a
  refresh token to the watcher, the archive and the hub's refresh.
- In the session, only in the process of the session agent, which gives it to the CLI as `CLAUDE_CODE_OAUTH_TOKEN`. It is not
  written under `$HOME`, so it is not in the saved state. An API key in the same pod is left out of the CLI's environment and of
  the settings file of each start (`claude/provider-address.js`): the CLI would prefer it, and it is billed.
- Not for a session with its own endpoint. The token would go to that server.

**A command in the session can read it**, like every other credential of the agent. The token is taken out of transcripts, uploads,
chat messages and titles as a value. That does not find it in an encoded form.

## Replacing and refusing

A replaced token goes to the running sessions, which restart with their conversation: the CLI reads the variable only at its
start. A sign-in inside such a session becomes an account of its own and never overwrites the token. The token account has an
identity for this (`setup-token:<id>`), because an upload without a known account is otherwise taken for the mounted one.

When the provider refuses the token (401, or 403 with the CLI's own kind `authentication_failed`), the session reports it once and
the account is marked. The session agent reads that from the conversation file and not from the screen, where the agent can write
the same words. Nobody is moved to another account because of it: which plan pays is the person's decision. A new token clears the mark.

The expiry date is what the person entered. The token itself does not contain it, so without a date there is no warning. With
one, a message goes out once, seven days before the end, through a session that runs on the token. The pass that renews sign-ins looks
for it (`AgentHub:ClaudeLoginRefresh`); switched off, there is no message. Like the other account events it reaches the webhook;
the chat relays post only questions and ends of sessions.

## Removing and handing over

After a token is removed, a session for which the person chose that account does not move to another one: it needs a new choice.
Every other session takes the default account at its next start, or another one that is available, and that plan then pays. The
page says so before it removes anything. An ownership handover moves a token only together with the other credentials, by the same
tick as a sign-in (`docs/apikey-handover.md`). The new owner can then use that person's plan until the token ends, and the dialog names it.

## Without the extension

An organisation can forbid extensions of Claude Code, and a setup token may not be allowed to ask for that policy. Our extension
(`docs/claude-code-mods.md`) reports limits and delivers messages. If it has not answered 60 seconds after the start, the session
says once what changes for the person, limits are read from the screen and messages arrive at the end of a turn.

## Older hubs

During a rolling update, or after going back, a hub from before this feature sees the account. The code of 1.47.0 was run on such a
secret: reading, writing back, limits, changing the default and a sign-in of a known person keep the token. One case does not: a
sign-in from a session that the older version started on this account, before the CLI has written down who signed in. It
overwrites the token, which then has to be stored again. Hiding the token inside a login file would avoid that, but older sessions would
then use it as a sign-in, with everything the separate form prevents. So: store tokens after the update is complete.

## Not chosen

- **Only a session secret named `CLAUDE_CODE_OAUTH_TOKEN`.** It works, but the hub does not know it is an account: no limits, no
  switch, no notice when it is refused, and a mounted sign-in beside it is confusing.
- **Moving a session away when its token is refused.** It would continue on another plan without anybody having decided that.
