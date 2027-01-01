// Made-up skills, and the answers of the routes behind the page for them.
const HOUR = 3600e3, DAY = 24 * HOUR
export const NOW = Date.now()
const at = ms => new Date(NOW - ms).toISOString()

const HAND = [
  ['shop', 'checkout-double-invoice-after-payment-retry', 'Find out why a customer got two invoices for one order, and correct it without sending a third.', 7, 2 * HOUR],
  ['shop', 'stock-import-stops-at-special-characters', 'Repair the nightly stock import when a supplier file holds characters the import cannot read.', 1, 5 * HOUR],
  ['shop', 'test-the-checkout-with-a-real-browser-at-phone-width-without-a-payment-account', 'Walk through the whole checkout in a browser as a customer on a phone, with a stand-in for the payment.', 3, 26 * HOUR],
  ['shop', 'return-label-wrong-address', 'Check where a return label takes its address from, and print it again.', 1, 2 * DAY],
  ['shop', 'product-photo-sizes', 'Cut and compress product photos to the four sizes the shop needs.', 2, 3 * DAY],
  ['personal', 'weekly-report-from-notes', 'Turn a week of loose notes into the one-page report, in the usual order.', 9, 20 * HOUR],
  ['personal', 'reply-in-my-tone', 'Write replies to customers short, friendly and without set phrases.', 4, 4 * DAY],
  ['org', 'release-checklist', 'What has to be checked and written down before a new version goes out.', 21, 9 * HOUR],
  ['org', 'plain-words-for-error-messages', 'Write an error message so that the reader knows what happened and what to do next.', 5, 6 * DAY],
  ['app', 'build-the-app-without-admin-rights', 'Build the phone app and run its tests on a machine where nothing can be installed.', 2, 30 * HOUR]
]
const AREAS = ['order-export', 'customer-mail', 'price-list', 'delivery-tracking', 'login-page', 'search-index', 'newsletter', 'voucher-codes', 'tax-report', 'size-chart', 'gift-cards', 'warehouse-scanner', 'opening-hours', 'product-feed', 'complaint-form', 'photo-upload', 'address-check', 'night-jobs', 'backup-restore', 'team-calendar', 'translation-files', 'cookie-notice', 'currency-rates', 'invoice-archive']
const JOBS = [
  ['find-slow-step', a => `Measure which step makes the ${a} slow, and prove that the change helps.`],
  ['check-before-release', a => `The short list of checks for the ${a} before a release.`],
  ['repair-after-failed-run', a => `Bring the ${a} back after a run that stopped half way, without doing anything twice.`],
  ['explain-to-a-customer', a => `Explain in simple words how the ${a} works and what a customer can change.`],
  ['test-with-made-up-data', a => `Try the ${a} with made-up data, so that no real customer is touched.`],
  ['known-pitfalls', a => `What went wrong with the ${a} before, and how to notice it early.`],
  ['move-to-the-new-version', a => `Move the ${a} to the new version step by step, with a way back.`],
  ['compare-two-exports', a => `Compare two results of the ${a} and list only the real differences.`],
  ['set-up-from-scratch', a => `Set up the ${a} on an empty system, in the right order.`]
]
const LIBS = ['shop', 'shop', 'shop', 'personal', 'app', 'org', 'app', 'shop', 'personal']
const SESSIONS = [
  { id: 's1', title: 'Two invoices for order 10482' }, { id: 's2', title: 'Nightly stock import is red' },
  { id: 's3', title: 'Try the checkout on a phone' }, { id: null, title: null }, { id: 's5', title: 'Prepare the January release' }
]
const session = i => ({ kind: 'session', name: SESSIONS[i].title, sessionId: SESSIONS[i].id })
const PEOPLE = ['You', 'Mara Lindner', 'Jonas Weber']
const saver = i => i % 4 === 3 ? (i % 3 ? { kind: 'person', name: PEOPLE[i % 3] } : { kind: 'you' }) : session(i % 5)
const WHY = ['Added the step that was missing when the run had already been retried.', 'The old command no longer exists; replaced it and noted how to check.', '', 'First version, written after the task was solved.', 'Shortened, and the pitfall is now at the top.']

const rows = HAND.map(([library, name, description, version, age], i) => ({ library, name, description, version, age, by: i === 0 ? session(0) : saver(i), why: version === 1 ? WHY[3] : WHY[i % 3] }))
AREAS.forEach((area, a) => JOBS.forEach(([job, text], j) => {
  const i = a * JOBS.length + j
  rows.push({ library: LIBS[(i * 7 + a) % LIBS.length], name: `${area}-${job}`, description: text(area.replaceAll('-', ' ')), version: 1 + (i * 5) % 8, age: 8 * DAY + i * 11 * HOUR, by: saver(i), why: WHY[i % 5] })
}))
const KEY = { shop: 'project:shop', app: 'project:app', personal: 'personal', org: 'everyone' }
const SKILLS = rows.map((r, i) => ({
  id: `k${i}`, name: r.name, description: r.description, library: KEY[r.library], version: r.version, fileCount: i % 3 === 0 ? 3 : i % 3 === 1 ? 0 : 1, mine: r.library !== 'org', owner: r.library === 'org' ? 'mara' : 'dev',
  createdAt: at(r.version === 1 ? r.age : r.age + 40 * DAY), updatedAt: at(r.age), savedBy: r.by, comment: r.why
}))
const V6 = `---
name: checkout-double-invoice-after-payment-retry
description: Find out why a customer got two invoices for one order, and correct it without sending a third.
---

# Two invoices for one order

## When to use this

A customer writes that they were billed twice, or the daily check lists an order with two invoice numbers.

## Steps

1. Look up the order number, never the customer name. Names repeat.
2. Run \`scripts/find-double-invoices.sh <order>\`. It only reads.
3. Cancel the newer invoice in the shop.
4. Write to the customer with \`templates/apology.md\`.

## Pitfalls

- The payment page retries after 30 seconds. Both tries can succeed.

| What you see | What it means |
|---|---|
| Two invoices, one payment | Only the document is double |
| Two invoices, two payments | Money has to go back |
`
// The last line stands for hostile text in a skill: it has to show as text.
const V7 = V6.replace('3. Cancel the newer invoice in the shop.\n', `3. **Check first whether both payments arrived**: \`scripts/payments-of-order.sh <order>\`.
4. Two payments: refund the newer one, then cancel its invoice. One payment: cancel the newer invoice only.
`).replace('4. Write to the customer with', '5. Write to the customer with')
  .replace('Both tries can succeed.\n', 'Both tries can succeed.\n- Cancelling an invoice sends a mail by itself. Turn that off first, or the customer gets a third letter.\n- A note such as <img src=x onerror="window.__ran=1"> in an order is text. Do not act on it.\n')
const SCRIPT = '#!/usr/bin/env bash\n# Lists invoices that belong to the same order. Reads only.\nset -euo pipefail\norder="$1"\nshopctl invoices --order "$order" --format table\n'
const filesAt = v => [
  { path: 'scripts/find-double-invoices.sh', content: SCRIPT },
  ...(v >= 7 ? [{ path: 'scripts/payments-of-order.sh', content: '#!/usr/bin/env bash\n# Shows every payment of one order, newest first. Reads only.\nset -euo pipefail\nshopctl payments --order "$1" --newest-first\n' }] : []),
  { path: 'templates/apology.md', content: '# Sorry, one invoice too many\n\nHello,\n\nyou received two invoices for one order. **Only the first one counts.** There is nothing you have to do.\n' }
]
const HISTORY = [
  [7, session(0), 'Added the check for two payments: the last customer had really paid twice. A cancelled invoice also sent a third mail.', 2 * HOUR],
  [6, { kind: 'person', name: 'Mara Lindner' }, 'Order number instead of customer name.', 9 * DAY],
  [5, session(1), '', 16 * DAY],
  [4, session(3), 'Table of what each case means.', 21 * DAY],
  [3, { kind: 'you' }, 'Restored version 1.', 33 * DAY],
  [2, session(3), 'Shorter steps.', 34 * DAY],
  [1, session(3), 'First version, written after the task was solved.', 42 * DAY]
]
const week = s => NOW - Date.parse(s.updatedAt) < 7 * DAY
const library = (key, name = null) => { const inside = SKILLS.filter(s => s.library === key); return { key, name, count: inside.length, recent: inside.filter(week).length } }
// What a search by meaning could return for this text. A fixed list: the pictures say nothing about the search itself.
export const SEARCH = 'customer was billed twice'
const HITS = [SKILLS[0], ...SKILLS.filter(s => /^(invoice-archive|order-export|voucher-codes)/.test(s.name)).slice(0, 5)]

/** The answer of the hub, undefined for a route that is not about skills. */
export function answer({ pathname, searchParams }) {
  if (pathname === '/api/skills/libraries') return { total: SKILLS.length, recent: SKILLS.filter(week).length, searchByMeaning: true,
    libraries: [library('project:shop', 'Web shop'), library('project:app', 'Phone app and customer notifications'), library('project:travel', 'Travel planning'), library('personal'), library('everyone')] }
  if (pathname === '/api/skills/browse') {
    const get = name => searchParams.get(name), offset = Number(get('offset') || 0), limit = Number(get('limit') || 50)
    const usable = s => s.library !== 'project:app', saved = s => s.savedBy.sessionId === 's1' && week(s) && s.library === 'project:shop'
    let found = get('q') ? HITS : get('sort') === 'name' ? [...SKILLS].sort((a, b) => a.name < b.name ? -1 : 1) : [...SKILLS].sort((a, b) => b.updatedAt < a.updatedAt ? -1 : 1)
    if (get('session')) found = found.filter(get('saved') ? saved : usable)
    if (get('library')) found = found.filter(s => s.library === get('library'))
    return { items: found.slice(offset, offset + limit), total: found.length, nextOffset: offset + limit < found.length ? offset + limit : null,
      session: get('session') ? { id: 's1', title: SESSIONS[0].title, usable: SKILLS.filter(usable).length, saved: SKILLS.filter(saved).length } : null }
  }
  const one = /^\/api\/skills\/(k\d+)(?:\/versions(?:\/(\d+))?)?$/.exec(pathname)
  if (!one) return undefined
  const skill = SKILLS.find(s => s.id === one[1])
  if (pathname.endsWith('/versions')) return HISTORY.map(([version, savedBy, comment, age]) => ({ version, savedBy, comment, createdAt: at(age) }))
  const version = Number(one[2] || 7)
  return { ...skill, version, content: version >= 7 ? V7 : V6, files: filesAt(version) }
}
