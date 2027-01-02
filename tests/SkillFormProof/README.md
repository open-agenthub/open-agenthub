# The form for skills, when somebody saved the skill meanwhile

`form.mjs` uses the real page in two browser tabs against a running hub with PostgreSQL and object storage, and saves as a
session through the route that the runtime uses. Nothing is mocked; the session's pod is not started, only its token is read.

It checks that a save on top of an older version writes nothing, that text and files stay, and what the form says after a save
from a session, a restore, a deletion and for a project skill. It also takes the pictures at 1440 and 390 px.

```bash
HUB=http://127.0.0.1:8080 PAGE=http://127.0.0.1:5173 OUT=<folder> CHROMIUM=<binary> PLAYWRIGHT=<node_modules with playwright-core> \
KUBECTL=<kubectl> ADMIN_KUBECONFIG=<kubeconfig> node tests/SkillFormProof/form.mjs
```

It creates skills, a project and a session and removes the skills again. Do not run it against an instance that is in use.
