# Action dialogs

With the frontend development server on 127.0.0.1:5173, set PLAYWRIGHT_FROM
to an absolute package.json beside playwright-core with Chromium installed.
Set OUT to an existing folder outside the checkout. Run
`node tests/ActionDialogProof/browser.mjs --before` against the previous UI,
then omit the flag for the new UI. Browser-native prompts are outside the
page screenshot so the baseline shows their menu. The real sidebar uses a
fixture API. It checks keyboard cancellation and focus return, labelled
swatches, clearing, touch targets, failed rename duplicate submission, a held request during two Escape presses, native closure, failure of the post-create list refresh and focus after deleting rows
at 390 and 1440 px in both themes.

For the remaining dialogs run `node tests/ActionDialogProof/consent.mjs`
with a separate OUT folder. Run with --before against the earlier frontend
first (ORIGIN can point at a different local Vite port). Chromium opens
Settings and a session. The fixture returns a same-tab local redirect and
counts microphone requests without opening any device. Escape must leave
both counters at zero and return focus. Confirming must start exactly once.
The script also checks focus after skill and server removal, Git disconnect and license removal with local fixture responses.
