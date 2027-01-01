// Made-up skills in the shape the finished API would have. Fields today's API does not send are marked NEW.
const HOUR = 3600e3, DAY = 24 * HOUR
export const NOW = Date.parse('2027-01-01T11:30:00Z')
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
const PEOPLE = ['You', 'Mara Lindner', 'Jonas Weber']
// NEW: who saved the newest version, and why. Today only the version list of one skill says it.
const saver = i => i % 4 === 3 ? { kind: 'person', name: PEOPLE[i % 3] } : { kind: 'session', ...SESSIONS[i % 5] }
const WHY = ['Added the step that was missing when the run had already been retried.', 'The old command no longer exists; replaced it and noted how to check.', '', 'First version, written after the task was solved.', 'Shortened, and the pitfall is now at the top.']

const rows = HAND.map(([library, name, description, version, age], i) => ({ library, name, description, version, age, by: i === 0 ? { kind: 'session', ...SESSIONS[0] } : saver(i), why: version === 1 ? WHY[3] : WHY[i % 3] }))
AREAS.forEach((area, a) => JOBS.forEach(([job, text], j) => {
  const i = a * JOBS.length + j
  rows.push({ library: LIBS[(i * 7 + a) % LIBS.length], name: `${area}-${job}`, description: text(area.replaceAll('-', ' ')), version: 1 + (i * 5) % 8, age: 8 * DAY + i * 11 * HOUR, by: saver(i), why: WHY[i % 5] })
}))
export const SKILLS = rows.map((r, i) => ({
  id: `k${i}`, name: r.name, description: r.description, library: r.library, version: r.version, files: i % 3 === 0 ? 3 : i % 3 === 1 ? 0 : 1,
  createdAt: at(r.version === 1 ? r.age : r.age + 40 * DAY), updatedAt: at(r.age), savedBy: r.by, comment: r.why
}))
// A session in the web shop: its project, the person's own and what is shared with everyone.
export const inSession = SKILLS.filter(s => ['shop', 'personal', 'org'].includes(s.library))
export const savedBySession = SKILLS.filter(s => s.library === 'shop' && s.savedBy.id === 's1' && NOW - Date.parse(s.updatedAt) < 7 * DAY)
export const LIBRARIES = [
  { id: 'shop', kind: 'Project', name: 'Web shop', who: 'Used by every session in this project.' },
  { id: 'app', kind: 'Project', name: 'Phone app and customer notifications', who: 'Used by every session in this project.' },
  { id: 'travel', kind: 'Project', name: 'Travel planning', who: 'Used by every session in this project.' },
  { id: 'personal', kind: 'You', name: 'Personal', who: 'Used by all your sessions. Only you see them.' },
  { id: 'org', kind: 'Everyone', name: 'Organisation', who: 'Shared with everyone here. You can read them, not change them.' }
].map(l => ({ ...l, count: SKILLS.filter(s => s.library === l.id).length, recent: SKILLS.filter(s => s.library === l.id && NOW - Date.parse(s.updatedAt) < 7 * DAY).length }))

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
  [7, { kind: 'session', ...SESSIONS[0] }, 'Added the check for two payments: the last customer had really paid twice. A cancelled invoice also sent a third mail.', 2 * HOUR],
  [6, { kind: 'person', name: 'Mara Lindner' }, 'Order number instead of customer name.', 9 * DAY],
  [5, { kind: 'session', ...SESSIONS[1] }, '', 16 * DAY],
  [4, { kind: 'session', id: null, title: null }, 'Table of what each case means.', 21 * DAY],
  [3, { kind: 'person', name: 'You' }, 'Restored version 1.', 33 * DAY],
  [2, { kind: 'session', id: null, title: null }, 'Shorter steps.', 34 * DAY],
  [1, { kind: 'session', id: null, title: null }, 'First version, written after the task was solved.', 42 * DAY]
]
export const versionsOf = () => HISTORY.map(([version, savedBy, comment, age]) => ({ version, savedBy, comment, createdAt: at(age) }))
export const contentOf = (_, version) => ({ version, content: version >= 7 ? V7 : V6, files: filesAt(version) })
// What search by meaning would return: no result has the words that were typed.
export const SEARCH = { text: 'customer was billed twice', hits: ['checkout-double-invoice-after-payment-retry', ...SKILLS.filter(s => s.library === 'shop' && /^(invoice-archive|order-export|voucher-codes|tax-report)/.test(s.name)).slice(0, 4).map(s => s.name)] }
