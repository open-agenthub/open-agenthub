# Viewer approval status

Start the frontend dev server on loopback port 5173. With playwright-core and Chromium
installed, run `OUT=/path/to/screenshots node tests/ViewerApprovalProof/browser.mjs`.
Set PLAYWRIGHT_FROM to the absolute package.json of a separate installation if needed.
Use --before against the earlier page. The fixture supplies a working agent and a Viewer
without sending approvals to any external service. Screenshots stay outside the tree.

Run `psql -X -v ON_ERROR_STOP=1 -f tests/ViewerApprovalProof/plan.sql` against a local test
database for plans before and after the partial index. The HTTP checks in
SessionAccessHttpTests use PostgreSQL and the real list and share link controllers.
