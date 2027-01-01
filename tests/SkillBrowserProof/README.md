# Design of the skill browser (#1091), two variants

Step 1 of #1091: pictures to choose from, no product code. The real frontend runs against a stand-in hub, and
`vite.config.mjs` puts the design into it while it is served. It stops with an error when the place it edits has changed.

- **A** is a second tab in the Files pane of a session. **B** is a page in the sidebar, with a link from that pane.
- Both show the same components (`SkillOverview.vue`, `SkillReader.vue`), so the pictures differ in the place only.
- `fixtures.js` holds 226 made-up skills. Fields that today's API does not send are marked NEW there.
- Made up as well: the search results (a fixed list, not a real search), "Session starting" and "Disconnected".

```bash
cd frontend && npm ci && cd ../tests/SkillBrowserProof
export CHROMIUM=<chrome-headless-shell> PLAYWRIGHT=<folder with node_modules/playwright-core>
node pictures.mjs <pictures> [a|b]      # STATES=open,diff limits it
node sheet.mjs <pictures> <sheets> name:columns:height=b-open-1440-light,b-open-1440-dark
```

`pictures.mjs` also checks each picture: targets of 24 px (1440) and 44 px (390), no sideways scrolling, no page
error, and that markup inside a skill stays text.
