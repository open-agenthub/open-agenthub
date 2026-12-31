# Inbox focus in Chromium

Run `npm ci` in frontend and start `npm run dev -- --port 5979`.
From the repository root run `node tests/InboxFocusProof/check.cjs` with
playwright-core available (or set PLAYWRIGHT to its absolute module path).
Set CHROMIUM to a local browser executable if needed. SHOTS is an optional
screenshot path prefix outside the repository.

The test mounts the real component and styles with two local questions in
both themes. It checks initial focus, the ring, shortcut hints, movement
and returning to the list by keyboard.
