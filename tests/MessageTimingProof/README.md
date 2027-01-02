# Message timing in the session menu

Run the frontend dev server on port 5173. From the repository root, set OUT to a
directory for screenshots and run `node tests/MessageTimingProof/browser.mjs`.
Set PLAYWRIGHT_FROM to the absolute package.json of a local playwright-core
installation with Chromium. Use ORIGIN for a different dev server. For comparison,
run the same script with --before against the previous frontend.

The fixture returns only the mod handoff, as an older hub would. Check the
confirmation for a plain message at 390 and 1440 pixels in light and dark.
