// What a permission dialog of the agent CLI asks about (#835). The menu detector reads its choices
// and "Do you want to proceed?"; the person also has to see what they allow. The command comes from
// the tool's own input, relayed by the runtime, because a CLI scrolls a long one out of its dialog.
// The reason is on the screen only: no hook payload carries it. A dialog that cannot be tied to a
// relayed call shows its own lines instead.

const ASKS = /\b(?:do you want|would you like)\b/i
const OPTION = /^\s*[❯›>▶➤→]?\s*(\d{1,2})[.)]\s+\S/
// The solid rule above a dialog, and the dashed ones around the command inside it. Everything a
// command contributes is drawn indented, so only a rule from the first column to the last is the
// CLI's own: a command can print any other line that looks like one.
const SOLID = /^([─━▔▁═])\1*$/
const DASHED = /^([╌┄┈])\1*$/
const BAR = /^\s*[│┃]\s?/
// Claude Code's row for what it scrolled away above.
const HIDDEN = /^\s*↑ (\d+) more lines?\b/
const HOOK = /^Hook \S+ requires confirmation for this [^:]*:\s*/
const HOOK_HINT = /settings\.json to update hooks$/
// What our own PreToolUse hook says (claude/hooks/pretooluse-hook.sh), word for word. Another hook can
// write our name in front of anything, and the screen does not say whose hook it was.
const OWN = new RegExp('^Open AgentHub (?:' + [
  'asks you to confirm this\\.',
  '(?:is not connected to this session and cannot answer|sent no usable answer|could not be reached, so auto-approve and its other approval settings could not answer|refused this approval request \\(HTTP \\d{3}\\)|got no answer to this request in time)\\. Please decide here\\.'
].join('|') + ")(?: It would send the signed-in account's email address\\.)?$")
const NAMED = /open\s*agenthub/i

// Codex frames nothing. Its cursor is in the first column, and its question is always the dialog's top
// row; it cuts a long command at the end instead. A row of the command has the question's own
// indentation, so it can repeat the question and everything else here.
const CODEX = /^›\s*\d{1,2}\. /
const CODEX_QUESTION = /^ {2}(?:Would you like to|Do you want to)\b/
const CODEX_PART = /^ {2}(?:\$ |Reason:|Environment:)/
const CODEX_CUT = /^\s*\[… \d+ lines?\]/

// What Claude Code draws over its last row while a dialog is scrolled up and its choices are off the
// screen. Esc still cancels the dialog then, and Ctrl+End goes back to the choices.
const SCROLLED = /Waiting for your answer \(ctrl\+end\) ↓\s*$/
export const END_KEYS = '\x1b[1;5F'
export const PAGE_KEYS = { up: '\x1b[5~', down: '\x1b[6~' }

const squash = text => String(text).replace(/\s+/g, '')
const unbar = line => line.replace(BAR, '')
// A row without the one space and the bar the CLI draws in front of it, its own indentation kept.
const inner = line => line.replace(/^ ?[│┃] ?|^ /, '')

// The CLI's own rules on the screen. A row that the terminal wrapped can begin with any part of a
// command: the session has one size, which a wider window elsewhere may have set.
function ownRules(rows, { cols, wrapped = [] }) {
  const width = cols || Math.max(...rows.map(row => row.length))
  const find = pattern => rows.flatMap((row, index) => !wrapped[index] && row.length >= width && pattern.test(row) ? [index] : [])
  return { width, solid: find(SOLID), dashed: find(DASHED) }
}

// Where Codex's dialog starts, or null where that is not certain.
function codexStart(rows, at) {
  const first = rows.findIndex((row, index) => index < at && CODEX_QUESTION.test(row))
  // A part of a dialog above it: this one is inside a command whose own question was not recognised.
  if (first < 0 || rows.slice(0, first).some(row => CODEX_PART.test(row))) return null
  let last = first
  while (last < at && rows[last].trim() && !rows[last].endsWith('?')) last += 1
  if (last === at || !rows[last].trim()) return null
  // The question a second time: in the command, or the first one is the agent's text above the dialog.
  return { start: last + 1, title: rows.slice(first, last + 1).map(row => row.trim()).join(' '),
    twice: rows.some((row, index) => index > last && index < at && CODEX_QUESTION.test(row)) }
}

/**
 * The detected menu with `dialog`, the lines a permission dialog shows apart from its choices, and
 * how many it scrolled away. Any other menu is returned as it is. A dialog scrolled up to be read has
 * no choices on the screen: it is `scrolled`, with the rows it shows, so that it can be read and refused
 * without the terminal, which a phone shows in the card's place.
 * No row is left out but the CLI's own rules and the question, which is the title. Where the start of
 * the dialog is not certain, everything on the screen is in it and it is `cut`.
 * @param {{ cols?: number, wrapped?: boolean[] }} screen the terminal's width, and which rows it wrapped itself
 */
export function withDialog(menu, lines, screen = {}) {
  const rows = (lines || []).map(line => String(line ?? '').replace(/\s+$/, ''))
  if (!menu) {
    const last = rows.findLastIndex(line => line)
    if (last < 0 || !SCROLLED.test(rows[last])) return menu
    // From the dialog's own start, if that is on the screen. The last row is under the CLI's note.
    const { solid, dashed } = ownRules(rows.slice(0, last), screen)
    const from = (solid.at(-1) ?? -1) + 1
    const text = rows.slice(from, last).filter((_, index) => !dashed.includes(from + index)).map(inner).join('\n')
    return { kind: 'scrolled', title: '', options: [], text }
  }
  if (menu.kind !== 'choice') return menu
  const first = String(menu.options[0].number)
  const at = rows.findLastIndex(line => OPTION.exec(line)?.[1] === first)
  if (at < 0) return menu
  const codex = rows.slice(at).some(line => CODEX.test(line))
  // Codex's question stands above the command, whose last lines the menu detector took for the title.
  if (!ASKS.test(menu.title || '') && !(codex && /^Yes\b/.test(menu.options[0].label))) return menu
  const { width, solid, dashed } = ownRules(rows, screen)
  // The CLIs break their lines themselves. A row the terminal broke means that they draw for another
  // width, and xterm forgets the mark once a line feed moves onto such a row: then nothing is certain.
  const torn = Boolean(screen.wrapped?.some(Boolean))
  let title = menu.title, start = 0, end = at, cut = true, below = false
  if (codex) {
    const found = codexStart(rows, at)
    if (found) { start = found.start; title = found.title; cut = found.twice }
    below = rows.slice(start, at).some(line => CODEX_CUT.test(line))
  } else if ([...solid, ...dashed].some(index => index > at)) {
    // The choices begin above one of the CLI's own rules: not all of them are the CLI's.
    end = rows.length
  } else {
    const top = solid.findLast(index => index < at)
    if (top !== undefined) { start = top + 1; cut = false }
    while (end > start && !rows[end - 1]) end -= 1
    // The question itself is the notice's title: exactly the rows that read as its end.
    let asked = end
    for (let read = ''; asked > start && rows[asked - 1]; asked -= 1) {
      read = squash(unbar(rows[asked - 1])) + read
      if (!squash(title).endsWith(read)) break
    }
    end = asked
  }
  while (start < end && !rows[start]) start += 1
  while (end > start && !rows[end - 1]) end -= 1
  if (start >= end) return menu
  const hidden = rows.slice(at).map(line => Number(HIDDEN.exec(line)?.[1] || 0)).find(Boolean) || 0
  return { ...menu, title, dialog: { lines: rows.slice(start, end), width, hidden, cut: cut || below || torn || hidden > 0, ...(below ? { below } : {}),
    ...(codex ? { codex } : {}), rules: dashed.filter(index => index >= start && index < end).map(index => index - start) } }
}

// The rows between the dashed rules, without what the CLI draws in front of them. Without the upper
// rule, which a long command pushed off the screen, everything above the lower one is its end.
// The CLI puts its bar in front of every row or of none; a single row with one is the command's own.
function commandBlock({ lines, rules }) {
  if (!rules.length) return null
  const last = rules.at(-1)
  const from = rules.length > 1 ? rules.at(-2) + 1 : 0
  const rows = lines.slice(from, last)
  const barred = rows.length > 1 && rows.every(row => /^ [│┃](?: |$)/.test(row))
  const above = rules.length > 1 ? lines.slice(rules.length > 2 ? rules.at(-3) + 1 : 0, rules.at(-2)) : []
  return { rows: rows.map(row => barred ? row.slice(3) : row.replace(/^ /, '')), above, whole: rules.length > 1, from, last }
}

// Whether the CLI may have broken a line between these rows for want of room: then the screen does not
// say if the command has a line break there. Twice the width for anything beyond ASCII is too much for
// most of it, which only means the terminal's rows are shown.
function mayWrap(rows, width) {
  const cells = text => [...text].reduce((sum, char) => sum + (char > '\x7f' ? 2 : 1), 0)
  return rows.some((row, index) => index + 1 < rows.length && cells(row) + cells(/^\s*\S*/.exec(rows[index + 1])[0]) > width - 5)
}

// Whether the relayed call is the one on screen. A subagent can ask at the same time, and a card
// that showed the other one's command would have the person allow what they never read. Only the
// whole command on the screen proves it, each line on a row of its own and equal to it. A row that
// ends inside a line is no proof: the CLI wraps long lines without a mark, and a line break in that
// place is another command. Nor is a shared end, or that nobody else was reported to be asking: a
// report can be late or lost.
// The rows above it have to be the tool and the description of the same call: "Bash command
// (unsandboxed)" says something the card would not.
function onScreen({ tool, description, detail }, dialog) {
  if (!detail.trim()) return false
  const text = detail.replace(/\n+$/, '')
  const block = commandBlock(dialog)
  if (block) return block.whole && !dialog.cut && squash(block.above.map(inner).join('')) === squash(`${tool} command${description || ''}`) && block.rows.join('\n') === text && !mayWrap(block.rows, dialog.width)
  // Codex: one row "  $ command" and nothing else. The environment or reason it may draw above says more
  // than the call does, so those rows are shown as they are.
  return !dialog.cut && dialog.lines.length === 1 && /^\s*\$ /.test(dialog.lines[0]) && dialog.lines[0].replace(/^\s*\$ /, '') === text
}

// Why the person is asked. Read only below the CLI's own lower rule, where nothing of the command can
// stand; a dialog without one, or one that draws the hook's text above the content, gets no reason.
// Its rows are shown anyway.
function reasonOf(dialog) {
  if (!dialog.rules.length) return null
  const rows = dialog.lines.slice(dialog.rules.at(-1) + 1).filter(line => line.trim())
  if (!rows.length) return null
  const barred = rows.findIndex(line => !BAR.test(line))
  const hook = rows.slice(0, barred < 0 ? rows.length : barred).map(line => unbar(line).trim()).join(' ')
  if (!hook) {
    const text = rows.map(line => line.trim()).join(' ')
    return rows.some(line => BAR.test(line) || HOOK_HINT.test(line)) || /^Hook\b/.test(text) || NAMED.test(text) ? null : { source: 'cli', text }
  }
  if (!HOOK.test(hook)) return null
  // "[settings]" says only that the hook stands in some settings file, not in whose.
  const text = hook.replace(HOOK, '').replace(/\s*\[[^\]]*\]$/, '')
  // A pod started from an older image gives the bare name in every case it could not answer.
  if (text === 'Open AgentHub') return { source: 'agenthub', text: 'Open AgentHub gave the agent no answer: it could not be reached, or nobody decided in time. Please decide here.' }
  if (OWN.test(text)) return { source: 'agenthub', text }
  return { source: 'hook', text: NAMED.test(text) ? '' : text }
}

/**
 * The menu with `approval`: the tool, its description and the whole command when the relayed call
 * is the one on screen, else the dialog's own lines as `excerpt`; and the reason in both cases.
 * @param menu what withDialog returned
 * @param relayed the runtime's approval ({ tool, description, detail, more, complete, truncated }), if any
 */
export function withApproval(menu, relayed) {
  if (!menu?.dialog || menu.header !== undefined) return menu
  const { dialog, ...rest } = menu
  const reason = reasonOf(dialog)
  // Cut at the runtime's bound, the call has no end to compare.
  if (relayed && !relayed.truncated && onScreen(relayed, dialog)) {
    const { tool, description, detail, more, complete } = relayed
    return { ...rest, approval: { tool, description, detail, ...(more ? { more } : {}), ...(complete ? { complete } : {}), reason } }
  }
  const block = commandBlock(dialog)
  const excerpt = dialog.lines.flatMap((line, index) => dialog.rules.includes(index) ? []
    : [block && index >= block.from && index < block.last ? block.rows[index - block.from] : inner(line)]).join('\n').trimEnd()
  return { ...rest, approval: { excerpt, hidden: dialog.hidden, cut: dialog.cut, ...(dialog.below ? { below: true } : {}), reason: reason?.source === 'cli' ? null : reason } }
}
