// The way into New task, its folded parts and Edit for the browser proofs. In one place because a dozen
// proofs open this form on the way to what they prove, and each broke on its own when it changed (#783).
//   const { openNewTask, openDetails, setMode } = require('../new-task.cjs')     // .cjs
//   import newTask from '../new-task.cjs'                                         // .mjs
const FORM = '.new-task #new-task-text'

/** From any page of the shell, also on a phone, where the button is in the bottom bar. */
async function openNewTask(page, { details = false } = {}) {
  await page.locator('button[data-new-task]:visible, [data-phone-new]:visible').first().click()
  await page.locator(FORM).waitFor()
  if (details) await openDetails(page)
}

/** Description, auto-approve, auto-delete, image and resources are folded under the form. */
async function openDetails(page) {
  const more = page.locator('[data-new-more]')
  if (!await more.evaluate(e => e.open)) await more.locator('> summary').click()
  await page.locator('[data-new-more] .more-body').waitFor()
}

/** Secrets are in the developer settings of New task and Edit session (#857). */
async function openSecrets(page) {
  const toggle = page.locator('[data-advanced]')
  await toggle.waitFor()
  if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click()
}

/** 'Interactive', 'Autonomous' or 'Scheduled', the names the hub uses. */
async function setMode(page, mode) {
  await page.locator(`[data-when="${mode === 'Scheduled' ? 'routine' : 'now'}"]`).click()
  if (mode === 'Scheduled') return
  await openDetails(page)
  await page.locator('[data-autonomous]').setChecked(mode === 'Autonomous')
}

/** Stored secrets a session does not have yet are folded into the library (#698). */
async function openLibrary(page) {
  const toggle = page.locator('[data-library]:visible').last()
  // The list comes from the hub; a session that has every secret shows no library at all.
  await toggle.waitFor({ timeout: 3000 }).catch(() => {})
  if (await toggle.count() && await toggle.getAttribute('aria-expanded') === 'false') await toggle.click()
}

/** Edit sits in the session bar's ⋯. */
async function openEditSession(page) {
  await page.locator('[data-session-bar] [data-session-menu-toggle]').last().click()
  await page.locator('[data-edit-session]').click()
}

module.exports = { openNewTask, openDetails, openLibrary, openSecrets, setMode, openEditSession }
