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

const squash = text => String(text).replace(/\s+/g, '')
const unbar = line => line.replace(BAR, '')

/**
 * The detected menu with `dialog`, the lines a permission dialog shows apart from its choices, and
 * how many it scrolled away. Any other menu is returned as it is.
 */
export function withDialog(menu, lines) {
  if (menu?.kind !== 'choice' || !ASKS.test(menu.title || '')) return menu
  const rows = (lines || []).map(line => String(line ?? '').replace(/\s+$/, ''))
  const first = String(menu.options[0].number)
  const at = rows.findLastIndex(line => OPTION.exec(line)?.[1] === first)
  if (at < 0) return menu
  let start = at
  while (start > 0 && !RULE.test(rows[start - 1])) start -= 1
  // The question itself is the notice's title. Codex draws the command between it and the choices.
  let end = at
  while (end > start && !rows[end - 1].trim()) end -= 1
  const title = squash(menu.title)
  let asked = end
  while (asked > start && rows[asked - 1].trim() && title.includes(squash(unbar(rows[asked - 1])))) asked -= 1
  if (asked < end) end = asked
  else {
    const question = rows.findLastIndex((line, index) => index >= start && index < at && line.trim() && title.endsWith(squash(unbar(line))))
    if (question >= 0) start = question + 1
  }
  const body = rows.slice(start, end)
  while (body.length && !body[0].trim()) body.shift()
  while (body.length && !body.at(-1).trim()) body.pop()
  const hidden = rows.slice(at).map(line => Number(HIDDEN.exec(line)?.[1] || 0)).find(Boolean) || 0
  return body.length ? { ...menu, dialog: { lines: body, hidden } } : menu
}

// The rows between the dashed rules. Without the upper one, which a long command pushed off the
// screen, everything above the lower one is the end of the command.
function commandBlock({ lines }) {
  const rules = lines.flatMap((line, index) => DASHED.test(line) ? [index] : [])
  if (!rules.length) return null
  const last = rules.at(-1)
  const from = rules.length > 1 ? rules.at(-2) + 1 : 0
  return { text: squash(lines.slice(from, last).map(unbar).join('')), whole: rules.length > 1, from, last }
}

// Whether the relayed call is the one on screen. Two agents of one session can ask at once, and a
// card that showed the other one's command would have the person allow what they never read.
function onScreen(detail, dialog) {
  const wanted = squash(detail)
  if (!wanted) return false
  const block = commandBlock(dialog)
  if (!block) return squash(dialog.lines.map(unbar).join('')).includes(wanted)
  return Boolean(block.text) && (block.whole ? wanted === block.text : wanted.endsWith(block.text))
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
  if (relayed && !relayed.truncated && onScreen(relayed.detail, dialog))
    return { ...rest, approval: { tool: relayed.tool, description: relayed.description, detail: relayed.detail, reason } }
  const excerpt = dialog.lines.filter(line => !DASHED.test(line)).map(line => line.replace(/^ /, '')).join('\n').replace(/\n{3,}/g, '\n\n')
  return { ...rest, approval: { excerpt, hidden: dialog.hidden, reason: reason?.source === 'cli' ? null : reason } }
}
