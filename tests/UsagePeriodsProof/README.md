# Recorded usage proof

Set AGENTHUB_TEST_POSTGRES_CONNECTION_STRING to a disposable database. Run
from the repository root with the frontend development server stopped.

    PERIOD_PROOF_FILE="$PWD/frontend/periods.json" USAGE_PROOF_FILE="$PWD/frontend/row.json" dotnet test tests/AgentHub.Api.Tests --filter 'FullyQualifiedName~RecordedPeriodsFollow|FullyQualifiedName~DeletePreservesLastTitle'
    cp tests/UsagePeriodsProof/proof.html frontend/
    cd frontend && npm ci && npm run dev -- --port 5173

Copy capture.mjs to a scratch directory with playwright-core and
@sparticuz/chromium installed. Run node capture.mjs there. For the original
page use the same fixture in a base worktree and run node capture.mjs before.
Remove proof.html, row.json and periods.json from frontend afterwards.

The HTTP test runs the real controller and database with a local test
identity. Chromium replays its daily response with the clock fixed in April
and regroups those rows for control checks. The original view replays the
lifetime deleted-session fixture. These captures demonstrate layout and
interaction, not a live authenticated deployment or a like-for-like dataset.
