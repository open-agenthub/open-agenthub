# The choice about a repository's agent settings, on the page

```sh
CHROMIUM=/path/to/chrome-headless-shell PLAYWRIGHT=/folder/with/node_modules node tests/RepositorySettingsProof/page.mjs /tmp/shots [case]
```

Needs `npm ci` in `frontend` and `playwright-core` in `PLAYWRIGHT`. Starts the real frontend on port 5173 with a stand-in hub on
port 8080, at 1440 and 390 px, light and dark, and saves a picture of each case: New task with a listed and with another
repository, the session page with settings left out, kept because of local changes, without an answer and after a failed start,
and the webhook form. It checks the value before somebody chooses, the size of the targets (24 px, 44 px on a phone) and that
nothing scrolls sideways. `BEFORE=1 FRONTEND=<another checkout>/frontend` takes New task without the box.

It does not run a hub or a session. What the runtime does is in `tests/ProjectSettingsProof`.
