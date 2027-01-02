# The MCP server form in a real browser

Needs `npm ci` in `frontend/`, a Chromium (`CHROMIUM`) and a folder with playwright-core (`PLAYWRIGHT`).

- `node page.mjs <output folder> [case]`: pictures at 1440 and 390 px, light and dark, with a stand-in hub. Checks that a
  paste saves nothing and opens no address outside, the size of the targets, and that nothing scrolls sideways.
- `PSQL=unused node flow.mjs <AgentHub.Api.dll> <connection string, EMPTY database> <work folder>`: the real hub without a
  cluster. Pastes through the clipboard, then corrects and saves, mostly with the keyboard, and reads back what was
  stored. Unit tests cannot replace it: with them the text was in the field at the `paste` event, in a browser it is not.
