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
