# Session sharing in Chromium

Run the frontend dev server on 127.0.0.1:5173. Set PLAYWRIGHT_FROM to the
absolute path of a package.json beside a playwright-core installation with
its matching Chromium. Set OUT to an existing directory outside the checkout.
Run `node tests/SharePolicyProof/browser.mjs --before` with the previous
frontend and omit the flag with the changed one.

The script opens the Workspace and Share dialog with the keyboard in light
and dark at 390 and 1440 px. API and socket responses are fixtures. The
assertions cover the first field, terminal warning, original and added server
blocks, exact tool rules and focus after Escape. This exercises the UI and
request payload, not a real shared session or policy enforcement.
