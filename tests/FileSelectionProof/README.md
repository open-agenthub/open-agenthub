# Selecting files

Run the frontend dev server on 127.0.0.1:5173. Set PLAYWRIGHT_FROM to an
absolute package.json beside playwright-core with Chromium installed. Set OUT
to an existing directory outside the checkout. Run
`node tests/FileSelectionProof/browser.mjs --before` with the previous UI,
then omit the flag with the changed UI. The real Workspace uses fixture API
responses. At 390 and 1440 px in both themes the script checks the count,
keyboard selection, toggling all 180 files and one filtered match, initial focus on Keep, Escape, the exact deletion requests
and focus after deletion. Screenshots include the selection and confirmation.

For the quota response, set AGENTHUB_TEST_POSTGRES_CONNECTION_STRING to a
disposable PostgreSQL instance and run
`dotnet test tests/AgentHub.Api.Tests --filter FullyQualifiedName~SessionFileDeleteHttpPostgresTests`.
