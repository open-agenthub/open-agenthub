// The New task page (#783): kinds of work with examples, "ask me before" sentences, repeat presets.
// A kind only picks the examples and what is offered next to them; it is not stored.
export const KINDS = [
  { key: 'browser', name: 'Browser work', info: 'Click, type, download' },
  { key: 'code', name: 'Code', info: 'Work in a repository' },
  { key: 'research', name: 'Research', info: 'Find, compare, write up' }
]

// [Brackets] mark what the person fills in; the form refuses to schedule a task that still has any.
export const EXAMPLES = {
  browser: [
    ['Collect invoices from a portal', 'Open [supplier portal] and download all invoices from last month. Rename them by date and invoice number, then list the amounts in a spreadsheet.'],
    ['Compare prices across shops', 'Look up [products] in [shops] and put the prices side by side in a table.'],
    ['Move entries from a list into a web form', 'Take every row of [list] and enter it in [web form]. Stop if a field is unclear.'],
    ['Watch a page and report changes', 'Open [page] and write down what it lists now, so that a later look shows what is new.']
  ],
  code: [
    ['Fix a failing test', 'The test [name] fails about one run in five. Find the cause, fix it and run the suite ten times.'],
    ['Update dependencies', 'Update all minor versions, run the tests and prepare a pull request.'],
    ['Review a pull request', 'Review the pull request [link] for bugs and missing tests. Report what you find and change nothing.'],
    ['Write missing docs', 'Document every public endpoint that has no description yet.']
  ],
  research: [
    ['Compare suppliers', 'Find six suppliers for [product] in [country] and compare minimum order, price and delivery time.'],
    ['Summarise long documents', 'Read [documents or links] and write one page with the decisions that affect us.'],
    ['Collect trade fair dates', 'List the trade fairs for [industry] next year with date, city and stand prices.'],
    ['Check a claim', 'Check whether the figures in [article] hold up. Link the original sources.']
  ]
}

export function rulesFor(kind) {
  return [
    kind === 'code' ? { key: 'push', label: 'pushes to a repository', act: 'push to a repository' }
      : { key: 'send', label: 'sends or submits something', act: 'send or submit anything' },
    { key: 'spend', label: 'spends money', act: 'spend money' },
    { key: 'delete', label: 'deletes something', act: 'delete anything' }
  ]
}

// Plain sentences for the agent, no lock: no policy in the hub knows what buying is. A scheduled run
// has nobody to ask, so there the sentence says to leave it and report it.
export function rulesPrompt(kind, ticked, scheduled) {
  const acts = rulesFor(kind).filter(rule => ticked.includes(rule.key)).map(rule => rule.act)
  if (!acts.length) return ''
  const list = acts.length === 1 ? acts[0] : `${acts.slice(0, -1).join(', ')} or ${acts.at(-1)}`
  return scheduled
    ? `Nobody can answer you during this run. Do not ${list}. If the task needs it, leave that step out and say so in your result.`
    : `Before you ${list}, stop and ask the person first, and wait for the answer.`
}

// Words with which a task plainly asks for what a rule forbids. In a routine nobody is there to
// sort that out, so the page points at it. Only a hint: nouns ("minimum order", "read my emails") and
// negated verbs are left alone, and what it misses the rule still covers.
const ASKS = {
  send: /\b(send|submit|publish|reply to|forward|e-?mail (?:it|them|me|us|him|her|the|a|to)|verschick\w*|versende\w*|sende|senden)\b/gi,
  push: /\b(push|open a pull request|create a pull request|prepare a pull request|merge)\b/gi,
  spend: /\b(buy|purchase|pay|place an order|book|kaufe\w*|bestelle\w*|bezahle\w*)\b/gi,
  delete: /\b(delete|remove|erase|lösche\w*|entferne\w*)(?![\wäöüß])/gi
}
const NEGATED = /\b(?:not|never|don['’]t|without|no|nicht|nie|kein\w*)\s+(?:\S+\s+){0,2}$/i
export function ruleConflicts(task, kind, ticked) {
  return rulesFor(kind).filter(rule => ticked.includes(rule.key)).flatMap(rule => {
    const found = [...String(task || '').matchAll(ASKS[rule.key])].find(match => !NEGATED.test(task.slice(0, match.index)))
    return found ? [{ key: rule.key, word: found[0], act: rule.act }] : []
  })
}

// Mirrors SessionSystemPrompt.MaxLength in the backend, which counts the person's text and the rules
// together.
export const SYSTEM_PROMPT_MAX = 20000
export function withRules(systemPrompt, rules) {
  return [String(systemPrompt || '').trim(), rules].filter(Boolean).join('\n\n')
}

export function systemPromptError(systemPrompt, rules = '') {
  return withRules(systemPrompt, rules).length > SYSTEM_PROMPT_MAX
    ? `The system prompt${rules ? ' and the rules are' : ' is'} longer than ${SYSTEM_PROMPT_MAX.toLocaleString()} characters${rules ? ' together' : ''}. Shorten the system prompt.` : ''
}

// A task needs no name of its own: the first words of it are what the person recognises in the list.
export function titleFrom(task) {
  const line = String(task || '').trim().split('\n')[0].replace(/^[#>*\-\s]+/, '')
  const end = line.search(/[.!?](?:\s|$)/)
  const first = end > 0 ? line.slice(0, end) : line
  if (first.length <= 60) return first
  const cut = first.slice(0, 60)
  return `${cut.slice(0, cut.lastIndexOf(' ') > 30 ? cut.lastIndexOf(' ') : 60)}…`
}

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']
export const REPEATS = [
  { key: '* * *', label: 'Every day' },
  { key: '* * 1-5', label: 'Monday to Friday' },
  ...DAYS.map((day, i) => ({ key: `* * ${(i + 1) % 7}`, label: `Every ${day}` })),
  { key: '1 * *', label: 'First of the month' }
]
/** { repeat, time } of a cron expression the presets can say, else null: it stays a cron expression. */
export function fromCron(cron) {
  const [, minute, hour, rest] = /^(\d{1,2}) (\d{1,2}) (\S+ \S+ \S+)$/.exec(String(cron || '').trim()) || []
  if (rest === undefined || Number(minute) > 59 || Number(hour) > 23) return null
  const repeat = rest === '* * 7' ? '* * 0' : rest
  return REPEATS.some(option => option.key === repeat) ? { repeat, time: `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}` } : null
}
/** "Monday to Friday, 06:00", or the expression itself where the presets have no words for it. */
export function scheduleWords(cron) {
  const words = fromCron(cron)
  return words ? `${REPEATS.find(option => option.key === words.repeat).label}, ${words.time}` : String(cron || '')
}
export function toCron(repeat, time) {
  const [hour, minute] = String(time || '').split(':').map(Number)
  return Number.isInteger(hour) && Number.isInteger(minute) ? `${minute} ${hour} ${repeat}` : ''
}
