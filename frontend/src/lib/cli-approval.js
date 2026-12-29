// What a permission dialog of the agent CLI asks about (#835). The menu detector reads its choices
// and "Do you want to proceed?"; the person also has to see what they allow. The command comes from
// the tool's own input, relayed by the runtime, because a CLI scrolls a long one out of its dialog.
// The reason is on the screen only: no hook payload carries it. A dialog that cannot be tied to a
// relayed call shows its own lines instead.

const ASKS = /\b(?:do you want|would you like)\b/i
const OPTION = /^\s*[❯›>▶➤→]?\s*(\d{1,2})[.)]\s+\S/
// The solid rule above a dialog, and the dashed ones around the command inside it.
const RULE = /^\s*[─━▔▁═]{3,}/
const DASHED = /^\s*[╌┄┈]{3,}/
const BAR = /^\s*[│┃]\s?/
// Claude Code's row for what it scrolled away above.
const HIDDEN = /^\s*↑ (\d+) more lines?\b/
const HOOK = /^Hook \S+ requires confirmation for this .*:$/
const HOOK_HINT = /settings\.json to update hooks$/
// Our own PreToolUse hook starts every reason with this (claude/hooks/pretooluse-hook.sh).
const OWN = /^Open AgentHub\b/

// What Claude Code draws over its last row while a dialog is scrolled up and its choices are off the
// screen. Esc still cancels the dialog then, and Ctrl+End goes back to the choices.
const SCROLLED = /Waiting for your answer \(ctrl\+end\) ↓\s*$/
export const END_KEYS = '\x1b[1;5F'
export const PAGE_KEYS = { up: '\x1b[5~', down: '\x1b[6~' }

const squash = text => String(text).replace(/\s+/g, '')
const unbar = line => line.replace(BAR, '')
// A row without the one space and the bar the CLI draws in front of it, its own indentation kept.
const inner = line => line.replace(/^ ?[│┃] ?|^ /, '')

/**
 * The detected menu with `dialog`, the lines a permission dialog shows apart from its choices, and
 * how many it scrolled away. Any other menu is returned as it is. A dialog scrolled up to be read has
 * no choices on the screen: it is `scrolled`, with the rows it shows, so that it can be read and refused
 * without the terminal, which a phone shows in the card's place.
 */
export function withDialog(menu, lines) {
  if (!menu) {
    const last = (lines || []).findLastIndex(line => String(line ?? '').trim())
    if (last < 0 || !SCROLLED.test(lines[last])) return menu
    // From the dialog's own start, if that is on the screen. The last row is under the CLI's note.
    const shown = lines.slice(0, last)
    const text = shown.slice(shown.findLastIndex(line => RULE.test(line)) + 1).filter(line => !DASHED.test(line)).map(line => inner(line).trimEnd()).join('\n')
    return { kind: 'scrolled', title: '', options: [], text }
  }
  if (menu?.kind !== 'choice' || !ASKS.test(menu.title || '')) return menu
  const rows = (lines || []).map(line => String(line ?? '').replace(/\s+$/, ''))
  const first = String(menu.options[0].number)
  const at = rows.findLastIndex(line => OPTION.exec(line)?.[1] === first)
  if (at < 0) return menu
  let start = at
  while (start > 0 && !RULE.test(rows[start - 1])) start -= 1
  // The question itself is the notice's title. Codex draws the command between it and the choices.
  // Without the rule above it, the dialog's own start is off the screen.
  let cut = start === 0
  let end = at
  while (end > start && !rows[end - 1].trim()) end -= 1
  const title = squash(menu.title)
  let asked = end
  while (asked > start && rows[asked - 1].trim() && title.includes(squash(unbar(rows[asked - 1])))) asked -= 1
  if (asked < end) end = asked
  else {
    const question = rows.findLastIndex((line, index) => index >= start && index < at && line.trim() && title.endsWith(squash(unbar(line))))
    if (question >= 0) { start = question + 1; cut = false }
  }
  const body = rows.slice(start, end)
  while (body.length && !body[0].trim()) body.shift()
  while (body.length && !body.at(-1).trim()) body.pop()
  const hidden = rows.slice(at).map(line => Number(HIDDEN.exec(line)?.[1] || 0)).find(Boolean) || 0
  return body.length ? { ...menu, dialog: { lines: body, hidden, cut: cut || hidden > 0 } } : menu
}

// The rows between the dashed rules, without what the CLI draws in front of them. Without the upper
// rule, which a long command pushed off the screen, everything above the lower one is its end.
function commandBlock({ lines }) {
  const rules = lines.flatMap((line, index) => DASHED.test(line) ? [index] : [])
  if (!rules.length) return null
  const last = rules.at(-1)
  const from = rules.length > 1 ? rules.at(-2) + 1 : 0
  return { rows: lines.slice(from, last).map(inner), whole: rules.length > 1, last }
}

// Whether the relayed call is the one on screen. A subagent can ask at the same time, and a card
// that showed the other one's command would have the person allow what they never read. Only the
// whole command on the screen proves it, each line on a row of its own and equal to it. A row that
// ends inside a line is no proof: the CLI wraps long lines without a mark, and a line break in that
// place is another command. Nor is a shared end, or that nobody else was reported to be asking: a
// report can be late or lost.
function onScreen({ detail }, dialog) {
  if (!detail.trim()) return false
  const text = detail.replace(/\n+$/, '')
  const block = commandBlock(dialog)
  if (block) return block.whole && !dialog.cut && block.rows.join('\n') === text
  // Codex: one row "  $ command", and nothing after it.
  const at = dialog.lines.findIndex(line => /^\s*\$ /.test(line))
  return at >= 0 && at === dialog.lines.length - 1 && dialog.lines[at].replace(/^\s*\$ /, '') === text
}

function hookReason(lines) {
  const at = lines.findIndex(line => HOOK.test(unbar(line).trim()))
  if (at < 0) return null
  const text = []
  for (const line of lines.slice(at + 1)) {
    if (!BAR.test(line) || HOOK_HINT.test(line)) break
    text.push(unbar(line).trim())
  }
  // "[settings]" says only that the hook stands in some settings file, not in whose.
  return text.filter(Boolean).join(' ').replace(/\s*\[[^\]]*\]$/, '')
}

function reasonOf(dialog) {
  const hook = hookReason(dialog.lines)
  if (hook !== null) {
    // A pod started from an older image gives the bare name in every case it could not answer.
    if (hook === 'Open AgentHub') return { source: 'agenthub', text: 'Open AgentHub gave the agent no answer: it could not be reached, or nobody decided in time. Please decide here.' }
    if (OWN.test(hook)) return { source: 'agenthub', text: hook }
    return { source: 'hook', text: hook }
  }
  const block = commandBlock(dialog)
  const text = block ? dialog.lines.slice(block.last + 1).map(line => unbar(line).trim()).filter(Boolean).join(' ') : ''
  return text ? { source: 'cli', text } : null
}

/**
 * The menu with `approval`: the tool, its description and the whole command when the relayed call
 * is the one on screen, else the dialog's own lines as `excerpt`; and the reason in both cases.
 * @param menu what withDialog returned
 * @param relayed the runtime's approval ({ tool, description, detail, truncated }), if any
 */
export function withApproval(menu, relayed) {
  if (!menu?.dialog || menu.header !== undefined) return menu
  const { dialog, ...rest } = menu
  const reason = reasonOf(dialog)
  // Cut at the runtime's bound, the call has no end to compare.
  if (relayed && !relayed.truncated && onScreen(relayed, dialog))
    return { ...rest, approval: { tool: relayed.tool, description: relayed.description, detail: relayed.detail, reason } }
  // The hook's text stands below as the reason.
  const hook = dialog.lines.findIndex(line => HOOK.test(unbar(line).trim()))
  const hint = hook < 0 ? -1 : dialog.lines.findIndex((line, index) => index > hook && HOOK_HINT.test(line))
  const excerpt = dialog.lines.filter((line, index) => hint < 0 || index < hook || index > hint).filter(line => !DASHED.test(line)).map(inner).join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()
  return { ...rest, approval: { excerpt, hidden: dialog.hidden, cut: dialog.cut, reason: reason?.source === 'cli' ? null : reason } }
}
