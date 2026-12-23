// Clip A — the first concrete task: a blank New session, a clear brief, the agent and its saved
// account, auto-approve, the billing note, Start; the session in the list and on Home with its
// status; the agent's question under Needs you, answered there; the finished reply.
//
// The agent is real CLI execution in the test setup: the release's own session runtime and the
// pinned Claude Code (live-reel.sh) against a local test model. Its replies are scripted, so they
// carry the DEMO pill whenever they are on screen, and so does the API cost the backend computes
// from the test model's token counts. The saved "account" is a synthetic API key, never used.
//
// Run (rig up, backend-release.sh, the user has the synthetic key and has skipped the guide):
//   NODE_PATH=/opt/session-agent/node_modules CDP=http://<browser-pod>:9222 UI=https://<pod-ip>:5173 \
//   TAG_CHECKOUT=<v1.37.1 checkout> VARIANT=phone OUT=<dir> USER_NAME=bob node record-a.cjs
const { spawn } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')
const { open, signIn, recorder, sleep } = require('./reel-lib.cjs')

const UI = process.env.UI, OUT = process.env.OUT, USER_NAME = process.env.USER_NAME || 'bob'
const BRIEF = 'Turn my notes into a short weekly status update (five bullets) and save it as status-update.md.\n' +
  'Notes: website relaunch design signed off, build Monday; support backlog 41 → 18; two interviews this week; payment provider switch slips a week; release notes Thursday.'

;(async () => {
  const b = await open()
  const { page, PHONE } = b
  await signIn(page, UI, USER_NAME)
  await page.goto(UI + '/')
  await page.getByRole('button', { name: /Give an agent a task/ }).last().waitFor({ timeout: 30000 })
  await sleep(1500)
  const r = recorder(b, OUT)
  await r.start()
  let agent

  // 1. Home with nothing going on yet.
  r.mark('Home: nothing needs you, no sessions yet', 'real')
  await r.hold(1.2)
  await r.tap(page.getByRole('button', { name: /Give an agent a task/ }).last())
  await page.waitForSelector('[data-submit]')
  r.mark('New session: a blank form', 'real')
  await r.hold(0.8)

  // 2. The brief.
  await r.type(page.getByPlaceholder('e.g. Resolve ticket OPS-1423'), 'Weekly status update', 45)
  r.mark('Title typed', 'real')
  await r.hold(0.5)

  // 3. Agent and the saved account.
  await r.tap('[data-agent-option=Claude]')
  await r.tap('[data-auth-option=ApiKey]')
  await r.glide(page.getByText('stored for API billing').first())
  r.mark('Agent Claude, billing "API key": the saved key is used, "Use provider API billing" (synthetic key, no login)', 'real UI, synthetic key')
  await r.hold(1.2)

  // 4. Brief as the first message.
  await r.type('[data-new-task]', BRIEF, 22)
  r.mark('Brief written as the task (first message)', 'real')
  await r.hold(1.0)

  // 5. Auto-approve.
  await r.glide('[data-new-auto-approve]')
  r.mark('Auto approve: run tools without asking (left on for this task)', 'real')
  await r.hold(1.2)

  // 6. Start.
  await r.glide('[data-submit]', 'end')
  await r.tap('[data-submit]')
  await page.waitForURL(/\/s\//, { timeout: 30000 })
  const sessionId = decodeURIComponent(new URL(page.url()).pathname.split('/')[2])
  agent = spawn(path.join(__dirname, 'live-reel.sh'), [process.env.TAG_CHECKOUT, sessionId], { stdio: ['ignore', fs.openSync(path.join(OUT, 'agent.log'), 'w'), fs.openSync(path.join(OUT, 'agent.log'), 'a')] })
  r.mark('Start session → the session opens (real session on the rig backend)', 'real')
  await r.demo('agent replies come from a local test model')
  await page.waitForSelector('text=The agent asks you to decide', { timeout: 60000 })
  await sleep(600)
  r.mark('Real Claude Code CLI (pinned 2.1.355) runs; asks via decision_request (in-pod MCP → backend)', 'real CLI, test model reply')
  await r.hold(1.6)

  // 7. The list and Home.
  await r.tap('[data-navigation-toggle]')
  await page.waitForSelector('[data-session-pick]')
  r.mark('Session list: "Weekly status update" · Running · Interactive · Claude / API key', 'real')
  await r.hold(1.4)
  await r.tap('[data-nav-home]')
  await page.waitForSelector('text=Who is the status update for?')
  await r.demo('the question comes from a local test model')
  r.mark('Home: "One thing needs you" — the question under Needs you; running count and API cost', 'real inbox, test-model question and token counts')
  await r.hold(1.8)

  // 8. Answer it on Home.
  await r.tap(page.getByRole('button', { name: /The whole team/ }).first())
  await page.waitForFunction(() => !document.body.innerText.includes('Who is the status update for?'), null, { timeout: 30000 })
  r.mark('Answered on Home: "The whole team" → Needs you clears', 'real')
  await r.demo('agent replies come from a local test model')
  await r.hold(1.2)

  // 9. Back in the session: the finished reply.
  await r.tap('[data-navigation-toggle]')
  await r.tap(page.locator('[data-session-pick]', { hasText: 'Weekly status update' }).first())
  await page.waitForSelector('text=status-update.md is ready', { timeout: 60000 })
  await r.demo('agent replies come from a local test model')
  await sleep(800)
  await r.glide(page.getByText('status-update.md is ready').first(), 'start')
  r.mark('The agent continues with the answer: writes status-update.md, reports five bullets', 'real CLI and file write, test-model text')
  await r.hold(2.2)

  await r.finish({ sessionId, user: USER_NAME })
  agent?.kill()
  process.exit(0)
})().catch(e => { console.error(e); process.exit(1) })
