# Project secret browser proof

Run only on a disposable development installation. Use an empty personal library,
the real hub with local development authentication on 127.0.0.1:8080, PostgreSQL,
a disposable Kubernetes API and the frontend dev server on 127.0.0.1:5173.
Install playwright-core and its matching Chromium. Set PLAYWRIGHT_FROM to the
absolute path of the package.json next to that installation and OUT to an
existing directory outside the checkout.

Run `node tests/ProjectSecretProof/browser.mjs --before` against the previous UI,
then omit `--before` against the changed UI. The script creates a project called
Reports, uses keyboard navigation and synthetic values, loses the committed creation response on phones and interrupts the first
project update on desktops, changes one stored destination, and checks the real retry and stored selection.
It removes the project and secrets on completion. No session or live provider
is needed. This checks focus and masking in Chromium, not a screen reader or
delivery to a running agent.
