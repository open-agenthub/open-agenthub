# Agent file removal proof

Run the frontend dev server on 127.0.0.1:5173. Set PLAYWRIGHT_FROM to the
absolute path of a package.json beside playwright-core and install its Chromium.
Set OUT to an existing directory outside the checkout. Run
`node tests/AgentFileRemovalProof/browser.mjs --before` with the previous UI,
then omit the flag with the changed UI. The Workspace runs in Chromium with
fixture API responses. The script checks the earlier batch with the keyboard,
a name containing markup, the count beyond ten and the layout in both themes
at 390 and 1440 px.

Run the service proof against a disposable PostgreSQL database by setting
AGENTHUB_TEST_POSTGRES_CONNECTION_STRING and running
`dotnet test tests/AgentHub.Api.Tests --filter FullyQualifiedName~SessionFile`.
SessionFileDeleteHttpPostgresTests uses loopback HTTP with real controllers and a
memory object store. SessionFileRegistryPostgresTests exercises the two registry
instances, presentation orders and the earlier projection. For the tool contract
run `node --test --test-concurrency=1 test/files*.test.js` in agent-runtime/session-agent
after installing its dependencies.
