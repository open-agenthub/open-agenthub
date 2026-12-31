# Commit trailer setting in Chromium

Run Vite on loopback port 5988. From the repository root run
`node tests/TrailerSettingsProof/browser.cjs`. Set PLAYWRIGHT to the path of
playwright-core and CHROMIUM to the executable if needed. SHOTS is an optional
screenshot prefix outside the checkout. Use BEFORE=yes and UI pointing at the
base revision to record the original layout.

The test mounts New task and Session defaults with local policy responses. It
opens the actual link by keyboard, changes the instance value in the popup and
checks the draft and disabled checkbox on return. It does not change a hub.
