// Clip C — a shared session, reviewed and continued (Enterprise, local test licence, synthetic
// users). Two takes, joined with a cut because the user changes:
//   PART=owner         alice opens her finished session, shares it with bob as Collaborator; the
//                      dialog says what stays owner-only.
//   PART=collaborator  bob finds it under "Shared with me", reviews the conversation, sees "shared
//                      by alice" and his shorter menu, and sends a follow-up the agent continues.
// Ownership, the provider account and the session do not move: the session stays alice's, runs on
// her saved key, and bob's role is terminal input only.
//
// Run (licence.sh done; alice's session finished with live-reel.sh still running for it):
//   NODE_PATH=/opt/session-agent/node_modules CDP=http://<browser-pod>:9222 UI=https://<pod-ip>:5173 \
//   SESSION=<id> PART=owner|collaborator VARIANT=phone OUT=<dir> node record-c.cjs
const { open, signIn, recorder, sleep } = require('./reel-lib.cjs')

const UI = process.env.UI, OUT = process.env.OUT, SESSION = process.env.SESSION, PART = process.env.PART || 'owner'
const DEMO = 'test-model text'

;(async () => {
  const b = await open()
  const { page } = b
  const owner = PART === 'owner'
  await signIn(page, UI, owner ? 'alice' : 'bob')
  await page.goto(UI + (owner ? `/s/${SESSION}` : '/'))
  await sleep(4000)
  // Short strip texts: the who chip and the Enterprise marker share 390 px with them.
  const r = recorder(b, OUT, undefined, 'local test licence')
  r.who(owner ? 'alice · owner' : 'bob · collaborator')
  r.badge('Enterprise')
  await r.start()

  if (owner) {
    r.demo(DEMO)
    r.mark('Owner alice: her finished session "Weekly status update" (status-update.md done)', 'real session, test-model text')
    await r.hold(1.4)
    await r.tap('[data-session-bar] [data-session-menu-toggle]')
    await r.hold(0.6)
    await r.tap(page.getByText('↗ Share').last())
    await page.getByPlaceholder('Name, username, exact email, or group…').waitFor()
    r.demo('')
    r.mark('Share session: "Roles control terminal input. Session settings, shell access, projects, and sharing remain owner-only."', 'real (Enterprise, local test licence)')
    await r.hold(2.4)
    await r.type(page.getByPlaceholder('Name, username, exact email, or group…'), 'bob', 120)
    const option = page.locator('[role=option]', { hasText: 'bob' }).first()
    await option.waitFor()
    await r.hold(0.4)
    await r.tap(option)
    await r.tap('[data-person-role]')
    // The native select list is not part of a page screenshot; the choice shows in the field.
    await page.locator('[data-person-role]').selectOption('Collaborator')
    await r.hold(0.8)
    r.mark('Recipient bob (synthetic), role Collaborator (choices: Viewer, Collaborator)', 'real')
    await r.tap(page.getByRole('button', { name: 'Add', exact: true }))
    await page.locator('select', { hasText: 'Remove' }).first().waitFor()
    r.mark('Added: bob · Collaborator', 'real')
    await r.hold(2.2)
  } else {
    r.mark('Collaborator bob: Home', 'real')
    await r.hold(0.8)
    await r.tap('[data-navigation-toggle]')
    await page.waitForSelector('[data-toggle-group=shared]')
    r.mark('"Shared with me": Weekly status update · Running · Claude / API key · Collaborator', 'real')
    await r.hold(1.8)
    await r.tap(page.locator('[data-session-pick]', { hasText: 'Weekly status update' }).first())
    await page.getByText('status-update.md is ready').first().waitFor({ timeout: 30000 })
    r.demo(DEMO)
    await sleep(600)
    r.mark('Opens alice\'s session: the conversation (brief, question, answer, result)', 'real session, test-model text')
    await r.hold(0.8)
    await r.glide(page.getByText('Turn my notes into a short weekly status').first(), 'start')
    r.mark('Review: alice\'s brief at the top', 'real')
    await r.hold(1.6)
    await r.glide(page.getByText('status-update.md is ready').first(), 'start')
    r.mark('Review: the result', 'real session, test-model text')
    await r.hold(1.6)
    await r.tap('[data-session-bar] [data-session-menu-toggle]')
    r.mark('Bob\'s menu: "shared by alice"; Find, Files, Terminal — no Share, Pause, Edit or Shell (owner-only)', 'real role limits')
    await r.hold(2.2)
    await r.tap('[data-session-bar] [data-session-menu-toggle]')
    await r.hold(0.4)
    await r.type(page.getByPlaceholder('Message the agent…'), 'Please also add the office move on Friday.', 60)
    await r.hold(0.5)
    await page.keyboard.press('Enter')
    r.mark('Bob continues the work: "Please also add the office move on Friday." (Collaborator may send input)', 'real')
    await page.getByText('now has six points').first().waitFor({ timeout: 60000 })
    await sleep(600)
    await r.glide(page.getByText('now has six points').first(), 'center')
    r.mark('The agent continues in alice\'s session: updates status-update.md, six points', 'real CLI and file write, test-model text')
    await r.hold(2.4)
  }

  await r.finish({ part: PART, session: SESSION })
  process.exit(0)
})().catch(e => { console.error(e); process.exit(1) })
