# Email addresses from the sign-in provider

AgentHub takes a person's email address from the access token and uses it in three places: the share
dialogs find a person by their exact address, a Slack user is matched to an account by it, and Slack
direct messages go to it. Nobody can enter an address in AgentHub.

## Three states, stored with the address

| `email_verified` in the token | State | Used |
|---|---|---|
| `true` | confirmed | yes |
| `false` | not confirmed | no |
| missing or anything else | unknown | yes; the share dialog and the admin area mention it |

Boolean and string are both read, because providers send either.

- A new address starts with what its own token says.
- The same address without the claim keeps its state. A token of another client at the same provider may
  lack the claim, and must not turn "not confirmed" into "unknown".
- The address the state belongs to is stored beside it, and a state for another address counts as unknown.
  During a rolling update an older hub changes the address without knowing about the state.
- A token without an address changes nothing. Tokens of the MCP sign-in never carry one, so clearing the
  address there would remove it for everybody who uses MCP. The cost: an address the provider no longer
  sends stays until a token brings another one.
- The state is known from a person's next request after the update.

**Rejected: treat "missing" like "not confirmed".** Many providers never send the claim, often because the
organisation manages the addresses itself. Slack replies and finding people by address would have stopped
there with the update. The admin area names the number of such accounts instead.

## Several accounts with one address

If exactly one of them has it confirmed, the address is that account's. Accounts where the provider says
nothing do not count beside it. Such an account can stay for ever, for example the old one after a username
was changed. Two confirmed accounts, or several unknown ones, leave it open whose address it is.

## Where it applies

- **Share dialogs.** A person whose address is not confirmed is found by name or username only. A confirmed
  account hides unknown ones with the same address. When the typed text is an address and it is not confirmed
  for the person found, the dialog says how it found them: "Found by email address. Check the name." or "Found
  by name, not by this email address. Check the username." Both are calm notes, not warnings: with a provider
  that never sends the claim the first one shows every time. A username that is an address needs no note: it is
  what the provider identifies the person by.
- **Slack to AgentHub.** The address must belong to one account, by the rule above. Settings says so when
  it does not.
- **AgentHub to Slack.** Only "not confirmed" stops direct messages. The instance's fallback channel is not
  used then: the messages went to one person so far and would appear in front of everybody. A channel the
  person chose themselves still works. An address that two accounts have is not a reason: the messages are
  about the person's own sessions, and where the provider never sends the claim they would stop without a word.
