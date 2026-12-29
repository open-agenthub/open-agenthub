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

// The rows between the dashed rules, without what the CLI draws in front of them. Without the upper
// rule, which a long command pushed off the screen, everything above the lower one is its end.
const inner = line => line.replace(/^ ?[│┃] ?|^ /, '')
function commandBlock({ lines }) {
  const rules = lines.flatMap((line, index) => DASHED.test(line) ? [index] : [])
  if (!rules.length) return null
  const last = rules.at(-1)
  const from = rules.length > 1 ? rules.at(-2) + 1 : 0
  return { rows: lines.slice(from, last).map(inner), whole: rules.length > 1, last }
}

// Reads `rows` as the text `lines`, broken where the terminal is too narrow. Returns 'same' when every
// character was seen, 'maybe' when some whitespace was not (a tab, spaces at the end of a row), else ''.
// Spaces that are visible count: "a  b" and "a b" in quotes are two different commands.
function readAs(rows, lines, rest = lines[0]) {
  let line = 0, result = 'same'
  for (const [index, row] of rows.entries()) {
    let at = 0, taken = 0
    while (at < row.length) {
      if (rest[taken] === '\t' && row[at] === ' ') {
        while (row[at] === ' ' && at < row.length) at += 1
        while (rest[taken] === '\t' || rest[taken] === ' ') taken += 1
        result = 'maybe'
      } else if (row[at] === rest[taken]) { at += 1; taken += 1 } else return ''
    }
    rest = rest.slice(taken)
    if (!rest.trim()) {
      if (rest) result = 'maybe'
      line += 1
      if (line === lines.length) return index === rows.length - 1 ? result : ''
      rest = lines[line]
    } else if (!row) return ''
    else if (/^\s/.test(rest) && !/^\s/.test(rows[index + 1] || '')) { rest = rest.trimStart(); result = 'maybe' }
  }
  return ''
}

// Whether the relayed call is the one on screen. A subagent can ask at the same time, and a card
// that showed the other one's command would have the person allow what they never read. The whole
// command on the screen proves it. Its end alone does not, two commands can end alike: then only
// if the runtime says that nobody else can be asking (`sole`).
function onScreen({ detail, sole }, dialog) {
  if (!detail.trim()) return false
  const lines = detail.replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n')
  const block = commandBlock(dialog)
  if (!block) {
    // Codex: "  $ command", and nothing after it.
    const at = dialog.lines.findIndex(line => /^\s*\$ /.test(line))
    return at >= 0 && readAs(dialog.lines.slice(at).map((line, index) => index ? line.trimStart() : line.replace(/^\s*\$ /, '')), lines) === 'same'
  }
  if (block.whole) {
    const read = readAs(block.rows, lines)
    return read === 'same' || (read === 'maybe' && sole === true)
  }
  if (sole !== true || !block.rows.some(row => row.trim())) return false
  // The first visible row can be the start of a line or, wrapped, the rest of one.
  return lines.some((line, index) => {
    for (let from = 0; from >= 0 && from <= line.length; from = line.indexOf(block.rows[0], from + 1)) {
      if (readAs(block.rows, lines.slice(index), line.slice(from))) return true
      if (!block.rows[0]) return false
    }
    return false
  })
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
 * @param relayed the runtime's approval ({ tool, description, detail, truncated, sole }), if any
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
  const excerpt = dialog.lines.filter((line, index) => hint < 0 || index < hook || index > hint).filter(line => !DASHED.test(line)).map(line => line.replace(/^ /, '')).join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()
  return { ...rest, approval: { excerpt, hidden: dialog.hidden, reason: reason?.source === 'cli' ? null : reason } }
}
