// Chromium half of the #613 part B proof: while a real CLI waits in decision_request (proof.mjs
// with ANSWER_BY=browser), people open Home in the real web app (Vite, proxied to Host/) and act
// on the "Needs you" inbox. A viewer sees the request without controls; the owner sees the decision
// and a seeded tool approval with the sidebar count, approves the tool with "a" and decides with
// "2" — keyboard only. Screenshots at desktop and phone width go to OUT.
//
//   CDP=http://<browser pod>:9222 APP=http://<this pod>:5173 HOST=http://127.0.0.1:8081 OUT=<dir> \
//   NODE_PATH=<dir with playwright-core> node browser.mjs
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core');
const host = process.env.HOST || 'http://127.0.0.1:8081';
const app = process.env.APP;
const out = process.env.OUT || '.';
const checks = [];
const check = (ok, what, detail) => { checks.push({ ok: !!ok, what }); console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${detail ? ` — ${detail}` : ''}`); };
const as = user => fetch(`${host}/__as/${user}`, { method: 'POST' });
const api = async (user, url) => (await fetch(`${host}${url}`, { headers: { 'X-Proof-User': user } })).json();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const perm = `perm-${Date.now()}`;

// The approval the agent's other session is waiting on, as the policy hook would have filed it.
await fetch(`${host}/__seed/approval/s-codex/${perm}?tool=Bash&summary=${encodeURIComponent('rm -rf build && npm run deploy')}`, { method: 'POST' });

let decision;
for (let i = 0; i < 120 && !decision; i++) {
  decision = (await api('alice', '/api/decisions')).find(d => d.status === 'pending');
  if (!decision) await sleep(1000);
}
check(decision, 'the CLI\'s decision request is open', decision?.id);

const browser = await chromium.connectOverCDP(process.env.CDP);
// The session browser closes extra windows and contexts; drive the page it already shows.
const context = browser.contexts()[0];
const page = context.pages()[0] ?? await context.newPage();
await page.setViewportSize({ width: 1440, height: 900 });
const errors = [];
page.on('pageerror', e => errors.push(String(e)));

// A viewer: sees the decision, cannot answer, and the approval of a session they do not own is not theirs.
await as('victor');
await page.goto(app);
const viewerItem = page.locator(`[data-inbox-item="decision:${decision.id}"]`);
await viewerItem.waitFor({ timeout: 20_000 });
check(await viewerItem.locator('[data-decision-option]').count() === 0 && /owner or a collaborator answers/.test(await viewerItem.innerText()),
  'a viewer sees the decision without answer controls');
check(await page.locator(`[data-inbox-item="approval:${perm}"]`).count() === 0, 'a viewer is not shown the owner\'s tool approval');
await page.screenshot({ path: path.join(out, 'inbox-viewer.png') });

// The owner.
await as('alice');
await page.goto(app);
const item = page.locator(`[data-inbox-item="decision:${decision.id}"]`);
await item.waitFor({ timeout: 20_000 });
await page.locator(`[data-inbox-item="approval:${perm}"]`).waitFor({ timeout: 20_000 });
const text = await item.innerText();
check(text.includes('Deploy release 2.4 to production now?') && text.includes('The database migration cannot be rolled back.')
  && text.includes('urgent') && text.includes('closes in'), 'the owner sees question, context, urgency and deadline');
check((await page.locator('[data-nav-needs-you]').innerText()).trim() === '2', 'the sidebar counts both items next to Home');
const order = await page.locator('[data-inbox-item]').evaluateAll(nodes => nodes.map(n => n.dataset.inboxItem));
check(order[0] === `approval:${perm}` && order[1] === `decision:${decision.id}`, 'the urgent items come first, the approval before the decision', order.join(', '));
await page.screenshot({ path: path.join(out, 'inbox-owner-desktop.png') });
// A narrow mouse window keeps compact controls. Exercise the actual touch layout.
const driver = await context.newCDPSession(page);
await driver.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
await page.setViewportSize({ width: 390, height: 844 });
await page.screenshot({ path: path.join(out, 'inbox-owner-phone.png'), fullPage: true });
const phoneButton = await item.locator('[data-decision-option="0"]').boundingBox();
const phoneRow = await item.locator('.actions').boundingBox();
check(phoneButton && phoneButton.height >= 44 && phoneButton.width >= phoneRow.width * 0.95, 'on a phone each answer is a full-width 44 px target',
  phoneButton && `${Math.round(phoneButton.width)}×${Math.round(phoneButton.height)} in a ${Math.round(phoneRow.width)} px row`);
await driver.detach();
await page.setViewportSize({ width: 1440, height: 900 });

// Keyboard only: "a" allows the selected approval, "2" picks the decision's second option.
await page.locator('[data-needs-you]').focus();
await page.keyboard.press('a');
let approval;
for (let i = 0; i < 20 && approval?.decision !== 'allow'; i++) { await sleep(250); approval = await (await fetch(`${host}/__approval/${perm}`)).json(); }
check(approval?.decision === 'allow', '"a" allowed the tool call through the approval endpoint');
await page.locator(`[data-inbox-item="approval:${perm}"]`).waitFor({ state: 'detached', timeout: 10_000 });
await page.keyboard.press('2');
let stored;
for (let i = 0; i < 20 && stored?.status !== 'answered'; i++) { await sleep(250); stored = await api('alice', `/api/decisions/${decision.id}`); }
check(stored?.status === 'answered' && stored.answer === 'Wait until Monday' && stored.answeredBy === 'alice' && stored.answeredVia === 'web',
  '"2" answered the decision as the owner, from the web', stored && `${stored.answer} by ${stored.answeredBy}`);
await page.locator('text=NOTHING NEEDS YOU').waitFor({ timeout: 15_000 });
check(await page.locator('[data-nav-needs-you]').count() === 0, 'the inbox and the sidebar count are empty afterwards');
await page.screenshot({ path: path.join(out, 'inbox-owner-done.png') });
check(errors.length === 0, 'no page errors', errors.join(' | '));

await browser.close();
const result = { pass: checks.every(c => c.ok), passed: checks.filter(c => c.ok).length, total: checks.length };
console.log(`RESULT ${JSON.stringify(result)}`);
fs.writeFileSync(path.join(out, 'browser-result.json'), JSON.stringify({ result, checks }, null, 2));
process.exit(result.pass ? 0 : 1);
