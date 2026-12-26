# Deleted session usage

Set AGENTHUB_TEST_POSTGRES_CONNECTION_STRING to a disposable database. From the repository root run

    USAGE_PROOF_FILE="$PWD/frontend/row.json" dotnet test tests/AgentHub.Api.Tests --filter FullyQualifiedName~DeletePreservesLastTitle
    cp tests/DeletedUsageProof/proof.html frontend/
    cd frontend && npm ci && npm run dev -- --port 5173

Copy capture.mjs to a scratch directory with playwright-core and @sparticuz/chromium installed.
Run node capture.mjs there for the new label, and node capture.mjs before with the original frontend with a working font configuration. The views consume the
real store result through a local API fixture. Before replays the missing title,
after uses the exported row. Remove frontend/proof.html and frontend/row.json afterwards.
