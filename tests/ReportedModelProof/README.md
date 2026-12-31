# Model reports from native files

Use disposable homes only. Start the recording endpoint in ../UsageProof/mock-model.mjs
on loopback and use the configurations in ../UsageProof/run-agent.sh for Codex,
OpenCode and OpenClaw. Run a single local turn in each fresh home, with no inherited
provider environment. Use the Claude Messages setup from ../UsageProof/run-claude.sh.
Put homes in the scratch directory under claude, codex, opencode, openclaw and cursor.
For Cursor check version and help only. It has no verified local answer source.

With Node 26 run `node tests/ReportedModelProof/check.cjs <scratch> <claude-model-id>`.
The expected Claude id is the one the mock received. The reader exports the OpenCode
projection, so run once per fresh home. Verify the four model ids and the restart
boundary. This checks native evidence, not provider routing or account availability.

For the composer run Vite on port 5864 from frontend. Run `node tests/ReportedModelProof/browser.cjs`
with playwright-core available or set PLAYWRIGHT to the module path. CHROMIUM can name the browser
executable and SHOTS a screenshot path prefix outside the repository. To record the previous behavior
set BASELINE=1 and UI to the original Vite origin. This mounts the actual components with a local catalog.
