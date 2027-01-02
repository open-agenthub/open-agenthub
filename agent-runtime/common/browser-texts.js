'use strict';

/**
 * What the agent is told about its browser, in the capability block (platform-capabilities.js) and in
 * the browser server's own instructions (browser/server.mjs).
 *
 * A run of a scheduled session has nobody to type a password or read a code, and saying that a person
 * watches made it wait for one. AGENTHUB_MODE decides, because every pod template has it: a routine made
 * by an older version needs no change when its owner switches the browser on.
 */
const unattended = (env = process.env) => (env.AGENTHUB_MODE || '').toLowerCase() === 'scheduled';

const USE = 'browser_navigate opens a URL and starts the browser if needed; browser_snapshot returns the '
  + 'page text with element references for browser_click and browser_type; browser_screenshot shows the page. '
  + 'For a file use browser_click with download set to true, then browser_download_status with the transferId.';

const ALONE = 'It starts signed out in every run, and nobody can help. Do not solve a captcha, guess a code '
  + 'or repeat a refused password. If a sign-in, a code or a captcha makes the task impossible, call browser_blocked '
  + 'while that page is open. It ends the run as failed, so do not call it for one source you can do without. Then begin your last message '
  + 'with "Stopped at a sign-in:", the site and what it asked for. Call browser_stop when you no longer need '
  + 'the browser.';

const instructions = env => unattended(env)
  ? `A real Chromium browser for this scheduled run. Use it for pages that need clicking, typing or a sign-in. ${USE} ${ALONE}`
  : 'A real Chromium browser for this session, shown live to the user next to the conversation. Use it '
    + 'whenever a task involves a web page: reading a site, signing in, filling a form, or checking a UI you '
    + `built or started. ${USE.replace('shows the page', 'shows what the user sees')} When a sign-in needs the `
    + 'user (a password, a second factor), say so: they can type into the same browser.';

const capability = env => unattended(env)
  ? `- agenthub_browser: a real browser for this run (browser_navigate starts it; then browser_snapshot, browser_click, browser_type, browser_screenshot). ${ALONE}`
  : '- agenthub_browser: a real browser the user watches live. Use it for any web page, '
    + 'sign-in or check of a UI you built (browser_navigate starts it; then browser_snapshot, '
    + 'browser_click, browser_type, browser_screenshot).';

module.exports = { capability, instructions, unattended };
