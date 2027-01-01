# The skills page (#1091)

Three scripts. `backend.mjs`, `browser.mjs` and `fixtures.js` are their parts.

- `http.mjs`: the routes on the real backend, and how long they take with 3000 skills.
- `flow.mjs`: the real page in Chromium on the real backend: look around, search, compare, restore, go back, reload.
- `page.mjs`: pictures of ten states at 1440 and 390 px, light and dark, against a stand-in hub with 226 made-up skills.
  It checks each one: targets of 24 px (1440) and 44 px (390), no sideways scrolling, no page error, markup stays text.
  The search results are a fixed list; "Session starting" and "Disconnected" come from the stand-in.

```bash
cd frontend && npm ci && cd .. && dotnet build backend && cd tests/SkillBrowserProof
export CHROMIUM=<chrome-headless-shell> PLAYWRIGHT=<folder with node_modules/playwright-core>
export PSQL="psql -h 127.0.0.1 -p 54329 -U postgres -d skills"     # an EMPTY database for each run
node flow.mjs <AgentHub.Api.dll> "Host=127.0.0.1;Port=54329;Username=postgres;Database=skills" <work folder>
node http.mjs <the same arguments>
node page.mjs <pictures>
node sheet.mjs <pictures> <sheets> name:columns:height=b-open-1440-light,b-open-1440-dark
```

LOOK at the pictures: a count broken over two lines and an error in a 220 px column passed every check.

Every request is the user of the insecure development mode, so none of this proves what other people see. The rules for
several people are in `SkillBrowserPostgresTests`.
