# Workspace frame proof (#648, #649)

Before/after screenshots and layout measurements of the Workspace frame against a real backend,
plus an on-screen keyboard check on a 390 px phone. Generated screenshots and result JSON are not
committed; they go to the session's Files and the numbers into the PR.

## What it needs

The real-backend rig from the `agenthub-real-main-ux-rig` skill: the backend in OIDC mode with
the proof issuer (users alice, bob, carol), Postgres, S3 and a kube-apiserver, served through an
HTTPS Vite whose config proxies `/api`, `/ws` and `/__identity` (`vite.config.mjs` in the skill).
The session browser is reached over CDP.

Seed one interactive session owned by alice, share it with bob as Viewer and carol as
Collaborator, and create a Viewer share link:

```bash
node api.mjs bob GET /api/sessions; node api.mjs carol GET /api/sessions   # make the users known
node api.mjs alice POST /api/ee/sessions/$SESSION/shares/users '{"recipient":"bob","role":"viewer"}'
node api.mjs alice POST /api/ee/sessions/$SESSION/shares/users '{"recipient":"carol","role":"collaborator"}'
node api.mjs alice POST /api/ee/sessions/$SESSION/shares/links '{"role":"viewer"}'   # → /shared/<token>
```

## Running it

The session browser closes extra windows and contexts, so both runs use its one tab and the same
port: serve main on it, run `SIDE=before`, then serve this branch on it and run `SIDE=after`.

```bash
cd <main checkout>/frontend   && FRONTEND=$PWD npx vite --config ~/rig/ux/vite.config.mjs --port 5173 --strictPort
CDP=http://<browser-pod>:9222 UI_HOST=<pod-ip> SESSION=<id> SHARE=/shared/<token> OUT=<dir> SIDE=before node shots.cjs
cd <branch checkout>/frontend && FRONTEND=$PWD npx vite --config ~/rig/ux/vite.config.mjs --port 5173 --strictPort
CDP=http://<browser-pod>:9222 UI_HOST=<pod-ip> SESSION=<id> SHARE=/shared/<token> OUT=<dir> SIDE=after node shots.cjs
CDP=http://<browser-pod>:9222 UI_HOST=<pod-ip> SESSION=<id> node keyboard.cjs
```

`shots.cjs` signs in as alice (owner), bob (Viewer) and the share link at 1440×900 and 390×844
(mobile, touch), light and dark, and captures Home, Settings, the Workspace and the Terminal tab.
For every view it records whether the page scrolls sideways, each composer/bar control smaller than
the target size (44 px on a phone, 24 px on desktop), and the heights of the composer, the bar and
the conversation.

`keyboard.cjs` focuses the composer and opens a 336 px keyboard twice: Android Chrome style (the
layout viewport shrinks, `interactive-widget=resizes-content`) and iOS style (only
`visualViewport` shrinks, which `lib/viewport-keyboard.js` turns into `--keyboard-inset`). It
passes when the composer and the bar end above the keyboard and the conversation keeps a height.

`menu-keys.cjs` opens the ⋯ menu from the keyboard for the owner, a Viewer and the share link at
both widths and in both themes. It checks that Tab, Shift+Tab and the arrow keys only reach rendered
items inside the panel, that Escape gives focus back to the ⋯ button, and runs axe `color-contrast`
on the open panel (`AXE=<path to axe.min.js>`, from `npm pack axe-core`).

`terminal-keys.cjs` needs a live session agent for SESSION (the skill's `live.mjs`). On a 390 px
touch screen it types into the Shell and taps the key row: ↑ recalls the command, Ctrl-C cancels
the line, Tab completes `ech`. In the agent terminal it taps Esc, ↑, ↓ and Tab, and checks after
each tap that focus is still in the terminal and that the page sent the key's bytes.

```bash
CDP=… UI_HOST=… SESSION=<id> SHARE=/shared/<token> AXE=…/axe.min.js node menu-keys.cjs
CDP=… UI_HOST=… SESSION=<id> OUT=<dir> node terminal-keys.cjs
```

`composer-controls.cjs` (#665) signs in as the owner, the Viewer and the share link at 1440×900
with a mouse and at 768×1024 and 390×844 with touch, light and dark, and captures the Workspace
(and the owner's Terminal) with a close-up of the composer and the bar. For each control in the
composer row, the bar and the key row it records the drawn size, whether the row is one line, and
whether every pixel of the promised hit square — 44 px under `(pointer: coarse)`, 24 px otherwise,
centred on the control — hit-tests to that control (`elementFromPoint`), which fails a hit area
that is too small as well as one a neighbour's covers. It also flags a control whose label is wider than the control
(`scrollWidth > clientWidth`). With `CHAT_SESSION` and `CHAT_SHARE` (a `uiMode: chat` session and its
Viewer link) it measures the chat-stream composer too.

```bash
CDP=… UI_HOST=… SESSION=<id> SHARE=/shared/<token> CHAT_SESSION=<chat id> CHAT_SHARE=/shared/<chat token> OUT=<dir> SIDE=before node composer-controls.cjs
```

## Pitfalls

- Clear storage from a page of the app's own origin (the script uses `/__identity/keys`): a 404
  renders Chromium's error page, whose storage is not the app's, and the previous user stays
  signed in.
- A background tab never paints, so `page.screenshot` waits forever: keep one tab and raise it.
- Playwright's `touchscreen` needs a context created with `hasTouch`, which the session browser's
  one default context is not; send `Input.dispatchTouchEvent` over CDP instead.
