import { api } from '../api.js'
import { accountOptionLabel, accountsFor } from './agent.js'

// The getting-started guide (#692, docs/onboarding-guide.md). Every visible text lives in this
// file so a wording change is one edit here, not a hunt through the component.

export const GUIDE_VERSION = 1
const LOCAL_KEY = 'agenthub.onboarding'

// The assistant comes first and is marked as the suggestion (#700): it needs neither code nor the
// browser runtime, so it is the one path that works for everybody on every instance.
export const SUGGESTED_PATH = 'assistant'
export const PATHS = [
  {
    key: 'assistant', icon: '☼', title: 'Set up a personal work assistant',
    text: 'Research, drafts and follow-ups. It keeps working when your laptop is closed.'
  },
  {
    key: 'build', icon: '</>', title: 'Build or improve something',
    text: 'For people who already have code: an agent works on your app and shows you what it changed.'
  },
  {
    key: 'browser', icon: '◎', title: 'Get a recurring browser task done',
    text: 'An agent uses a real browser for research or data collection — once, or on a schedule.'
  },
]

// Steps per path. `signin` is shared; `team` is the optional last screen of every path.
export const STEPS = {
  build: ['goal', 'signin', 'git', 'session', 'outcome', 'team'],
  browser: ['goal', 'signin', 'browser-demo', 'browser-can', 'schedule', 'outcome', 'team'],
  assistant: ['goal', 'signin', 'assistant-demo', 'reach', 'schedule', 'outcome', 'team']
}

export function guideSteps(path, scheduled) {
  const steps = STEPS[path] || []
  return scheduled === false ? steps.filter(step => step !== 'schedule') : steps
}

export function nextStep(path, step, scheduled) {
  const steps = guideSteps(path, scheduled)
  return steps[steps.indexOf(step) + 1] || null
}

export const PROMPTS = {
  build: 'Look at this repository and suggest the three smallest improvements with the biggest benefit. Explain each in two sentences. Ask me before you change anything.',
  browser: 'Collect five suitable offers for [what you need] from public pages. Make a comparison table with price, key facts and the source link for each. Do not sign in anywhere and do not buy anything.',
  assistant: 'Compare [3 concrete options] for [my goal]. First ask me about missing must-have criteria. Deliver a table with cost, fit and sources and a reasoned recommendation. Get my decision before you contact anyone, buy or publish anything.',
  // Plain language on purpose: the agent knows its own tools; the person reading this should not
  // have to. "Ask me" is what makes the agent use its question tool, which reaches Needs you.
  team: [
    'You lead a small team with one job: prepare a well-reasoned decision on [question]. Work in this project.',
    '1. First ask me for the must-have criteria and how many helpers you may start: none, one or two. Start no helper before I answer.',
    '2. With none, do the research and the review yourself. With one, start one helper that finds the options and then checks them for weak points. With two, start a "Research" helper that finds 3 to 5 options with sources, and a "Reviewer" helper that checks them for weak points and counter-arguments. Start helpers in this project and let them delete themselves after one day.',
    '3. Have the helpers message you their results. Then write me a one-page decision: the options, a table with cost, fit and sources, your recommendation and the open risks.',
    '4. Do not contact anyone outside this team, buy anything, sign in anywhere or publish anything without asking me first.',
    '5. When you are done, delete the helpers and tell me.'
  ].join('\n')
}

// One finished row of the assistant's comparison (#700), so "a table with cost, fit and sources"
// is something a person can picture before they start. Marked as an example in the guide.
export const EXAMPLE_RESULT = {
  columns: ['Option', 'Cost', 'Fit', 'Source'],
  row: ['B · Online project board', '12 € per person and month', 'Meets 4 of 5 must-haves — no offline mode', 'example.com/pricing']
}

// A scheduled version of the first task, for the "Make it regular" step.
export const SCHEDULED_PROMPTS = {
  browser: 'Every Monday: collect five suitable offers for [what you need] from public pages and update the comparison table with price, key facts and source links. Tell me what changed since last week. Do not sign in anywhere and do not buy anything.',
  assistant: 'Every weekday morning: give me a short summary of [topic or sources] and list anything I should decide today. Ask me before you contact anyone, buy or publish anything.'
}

// Ready-made tasks by job (#700), on the first screen for people who would rather start from an
// example than pick a path. Each one works once and on a schedule, so it says what to do when
// nothing is new, and every one ends in what the agent must not do: a scheduled run does not ask
// before each step (scheduled sessions approve their own tool requests), so the task's own rules
// are what keeps it in bounds.
export const TEMPLATES = [
  {
    key: 'office', job: 'Office', title: 'A short briefing to start the day',
    result: 'At most five points with links, from pages you choose.',
    prompt: 'Read [2–3 web pages I follow, e.g. a supplier’s news page] and tell me what was published there in the last day. Give me at most five bullet points, each with the link and one sentence on why it matters for [my job]. If nothing is new, say so in one line. If a page cannot be read or its publication date is unclear, say so; do not treat that as nothing new. Only read: do not sign in, fill in forms or send anything.'
  },
  {
    key: 'sales', job: 'Sales', title: 'A list of possible customers, with sources',
    result: 'Up to ten companies in a table, each with the public page it came from.',
    prompt: 'Find up to ten [type of company] in [region] that might need [what we offer]. Make a table with the name, the website, one sentence on why they could fit, and the public page you found them on. Use public pages only. Do not contact anyone and do not sign up or sign in anywhere.'
  },
  {
    key: 'research', job: 'Research', title: 'A question answered with sources',
    result: 'A short answer first, then where the sources agree and disagree.',
    prompt: 'Answer this question: [your question]. Use three to five reliable sources. Give a short answer first, then what the sources agree and disagree on, with a link for each. Mark anything you are not sure about. Do not sign in anywhere.'
  },
  {
    key: 'personal', job: 'Personal', title: 'Keep an eye on a price',
    result: 'The lowest total price found at your chosen shops, with a source and check date.',
    prompt: 'Check the price of [product] at [2–3 shops]. Compare the same product variant and delivery destination. Tell me the lowest total price including delivery, with the link and the date you checked. If delivery cost, stock or a price cannot be verified, mark it unknown; do not rank an incomplete total as the cheapest. Do not buy anything, do not sign in and do not create an account.'
  }
]

export const WEEKDAY_HOUR = 8
export const RUN_COST_TEXT = 'Each run uses your AI account and counts against your plan’s limits or incurs API usage charges.'
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
export const WEEKDAYS = [1, 2, 3, 4, 5]
// "Mon–Fri", "Mon", "Sun–Thu": consecutive days as a range, the rest listed.
export function daysLabel(days) {
  const sorted = [...new Set(days)].sort((a, b) => a - b)
  if (sorted.length > 2 && sorted.every((d, i) => i === 0 || d === sorted[i - 1] + 1))
    return `${DAY_NAMES[sorted[0]]}–${DAY_NAMES[sorted.at(-1)]}`
  return sorted.map(d => DAY_NAMES[d]).join(', ')
}
function cronDays(days) {
  const sorted = [...new Set(days)].sort((a, b) => a - b)
  const consecutive = sorted.length > 2 && sorted.every((d, i) => i === 0 || d === sorted[i - 1] + 1)
  return consecutive ? `${sorted[0]}-${sorted.at(-1)}` : sorted.join(',')
}
// Keep weekdays in the selected zone even when UTC would fall on the previous day.
export function scheduleSummary({ hour = WEEKDAY_HOUR, days = WEEKDAYS } = {}) {
  const localDays = days.length === 5 && days.every((d, i) => d === i + 1) ? 'on weekdays' : `every ${daysLabel(days)}`
  const localTime = `${hour}:00`
  return {
    cron: `0 ${hour} * * ${cronDays(days)}`, localDays, localTime,
    label: `Run ${localDays} at ${localTime} your time`,
    line: `Runs ${localDays} at ${localTime} your time.`
  }
}

// Short definitions for the guide's four product words (#700). Shown the first time a word
// appears on a screen: a person can enter the guide on any screen (Back, a resumed step), so
// "first in the guide" has to mean "first on the screen they are looking at".
export const GLOSSARY = {
  agent: { term: 'Agent', text: 'An AI tool such as Claude Code or Codex that works on a task for you. It runs on this AgentHub server with your own AI account.' },
  session: { term: 'Session', text: 'A conversation with one agent, with its files and, if enabled, a browser.' },
  project: { term: 'Project', text: 'A place to group related sessions; agents can message each other where their tools and permissions allow.' },
  'needs-you': { term: 'Needs you', text: 'Questions and tool-approval requests you are allowed to answer, shown on Home.' }
}

// Titles and cadence for the scheduled tasks above: the title so the task can be found on Home by
// name the next day, the cadence so the advice, the task text and the form say the same thing.
export const SCHEDULED_TITLES = { browser: 'Weekly comparison', assistant: 'Morning summary' }
export const SCHEDULED_CADENCE = { browser: { hour: 8, days: [1] }, assistant: { hour: 8, days: WEEKDAYS } }

// The small team is the first example; the larger one is an illustration only, which is why it
// gets no prompt of its own: a team of ten costs real money and should be grown step by step.
export const SMALL_TEAM = {
  name: 'Lead', note: 'Writes a one-page decision',
  children: [
    { name: 'Research', note: 'Finds sources and options' },
    { name: 'Reviewer', note: 'Checks the counter-arguments' }
  ]
}
export const LARGE_TEAM = {
  name: 'Lead', note: 'Sets goals, reports to you',
  children: [
    { name: 'Development lead', note: 'Plans the work', children: [{ name: 'Coder' }, { name: 'Tester' }] },
    { name: 'Marketing lead', note: 'Plans campaigns', children: [{ name: 'Writer' }] },
    { name: 'Sales lead', note: 'Prepares offers', children: [{ name: 'Researcher' }] },
    { name: 'Support lead', note: 'Answers questions', children: [{ name: 'Helper' }] }
  ]
}

export const TOKEN_GUIDE_URL = 'https://open-agenthub.github.io/docs/git'

// The demos run as ordinary sessions on the user's own account. They delete themselves two hours
// after their last activity, so a demo that is walked away from does not linger in the list.
export const DEMO_AUTO_DELETE_SECONDS = 2 * 60 * 60
export const DEMOS = {
  browser: {
    step: 'browser-demo',
    title: 'Demo · Browser',
    prompt: 'Open https://example.com in your browser. Describe the page in two sentences, then wait for me.'
  },
  assistant: {
    step: 'assistant-demo',
    title: 'Demo · Assistant',
    // Names the tool on purpose: the loop back to the guide (S10) depends on the question reaching
    // Needs you, and a demo that asks in its own chat instead would leave the person waiting.
    prompt: 'Introduce yourself in three sentences as my work assistant. Then use decision_request to ask me which of these I want first: a short research summary, a draft e-mail, or a weekly to-do list. Do the one I choose in a few lines, then stop.'
  }
}

export function emptyState() {
  return { version: GUIDE_VERSION, path: null, done: [], demoSessionIds: [], dismissedAt: null, completedAt: null }
}

function normalize(state) {
  const base = emptyState()
  if (!state || typeof state !== 'object') return base
  return {
    ...base,
    path: PATHS.some(p => p.key === state.path) ? state.path : null,
    done: Array.isArray(state.done) ? state.done.filter(s => typeof s === 'string').slice(0, 32) : [],
    demoSessionIds: Array.isArray(state.demoSessionIds) ? state.demoSessionIds.filter(s => typeof s === 'string').slice(0, 8) : [],
    dismissedAt: state.dismissedAt || null,
    completedAt: state.completedAt || null
  }
}

function readLocal() {
  try { return JSON.parse(localStorage.getItem(LOCAL_KEY) || 'null') } catch { return null }
}
function writeLocal(state) {
  try { localStorage.setItem(LOCAL_KEY, JSON.stringify(state)) } catch { /* the guide works without it */ }
}

// Returns { state, stored }. `stored` is false for a user who never touched the guide, which is
// the only case in which it opens by itself. A backend without the endpoint (a rolling upgrade)
// answers 404; the browser's copy then stands in so the guide neither breaks nor nags.
export async function loadGuideState() {
  try {
    const remote = await api.getOnboarding()
    return remote ? { state: normalize(remote), stored: true } : { state: emptyState(), stored: false }
  } catch (e) {
    const local = readLocal()
    if (e?.status === 404 || e?.status === 405) return { state: normalize(local), stored: !!local }
    // Any other failure: do not open the guide on a guess, an outage is not a first visit.
    return { state: normalize(local), stored: true }
  }
}

export async function saveGuideState(state) {
  const clean = normalize(state)
  writeLocal(clean)
  try { await api.saveOnboarding(clean) } catch { /* kept in this browser; the guide stays usable */ }
  return clean
}

export function markDone(state, step) {
  return state.done.includes(step) ? state : { ...state, done: [...state.done, step] }
}

// "Done" means the person got the path's result (started its task, or finished the path);
// "Viewed" only that they looked at it. A tick for merely clicking Next promised too much.
export function pathProgress(state, path) {
  const done = state?.done || []
  if (done.includes(`${path}:started`) || done.includes(`${path}:team`)) return 'done'
  return done.some(step => step.startsWith(`${path}:`)) ? 'viewed' : null
}

// Opens by itself only for someone who has never seen it and owns no session yet: a person who
// has been using AgentHub before this release must not be greeted by a tutorial.
export function shouldAutoOpen({ stored, sessions }) {
  if (stored) return false
  return !(sessions || []).some(s => !s.accessRole || s.accessRole === 'Owner')
}

export function signInStatus(status = {}) {
  return {
    Claude: { subscription: !!status.claudeSubscription, apiKey: !!status.anthropicApiKey },
    Codex: { subscription: !!status.codexSubscription, apiKey: !!status.openAiApiKey }
  }
}

export const DEMO_AGENTS = ['Claude', 'Codex']
const PROVIDER = { Claude: 'Claude', Codex: 'Codex (OpenAI)' }

// What a demo can run on, one option per stored login or key of an allowed agent. With nothing
// stored, the person picks an agent and signs in inside the demo — never a silent choice of an
// agent they cannot use (a Codex-only instance must not be offered Claude).
export function demoAccountOptions({ status = {}, accounts = {}, allowed = DEMO_AGENTS } = {}) {
  const agents = DEMO_AGENTS.filter(a => allowed.includes(a))
  const signIn = signInStatus(status)
  const ready = []
  for (const agent of agents) {
    const logins = accountsFor(accounts, agent).filter(a => !a.needsLogin)
    for (const account of logins) {
      ready.push({ key: `${agent}:sub:${account.id}`, agent, authMode: 'Subscription', credentialId: account.id, billing: 'plan',
        label: `${PROVIDER[agent]} — ${accountOptionLabel(account)}` })
    }
    // An older backend has the flag but no account listing.
    if (!logins.length && signIn[agent].subscription) {
      ready.push({ key: `${agent}:sub`, agent, authMode: 'Subscription', credentialId: null, billing: 'plan', label: `${PROVIDER[agent]} — your plan` })
    }
    if (signIn[agent].apiKey) {
      ready.push({ key: `${agent}:key`, agent, authMode: 'ApiKey', credentialId: null, billing: 'key', label: `${PROVIDER[agent]} — API key` })
    }
  }
  if (ready.length) return ready
  return agents.map(agent => ({ key: `${agent}:signin`, agent, authMode: 'Subscription', credentialId: null, billing: 'signin',
    label: `${PROVIDER[agent]} — sign in when the demo opens` }))
}

export const BILLING_TEXT = {
  plan: 'It counts against your plan’s usage limits.',
  key: 'It is billed per use to your API key — usually a few cents.',
  signin: 'You sign in to your plan when it opens; it then counts against your plan’s usage limits.'
}

export function demoPayload(kind, option, autoApprove) {
  const demo = DEMOS[kind]
  return {
    title: demo.title,
    mode: 'Interactive',
    // The backend knows 'terminal' and 'chat' only; the Workspace view is chosen on the client
    // (initialUi), exactly as New session does it.
    uiMode: 'terminal',
    prompt: demo.prompt,
    agent: option.agent,
    authMode: option.authMode,
    ...(option.credentialId ? { credentialId: option.credentialId } : {}),
    autoApprove: !!autoApprove,
    autoDeleteAfterSeconds: DEMO_AUTO_DELETE_SECONDS,
    autoDeleteFrom: 'lastActivity'
  }
}

// The one line the bar over a demo session shows, from the session's real state rather than
// from the fact that it was created.
export function demoStatus(kind, session, { asked = false, answered = false } = {}) {
  if (!session) return { tone: 'muted', text: 'This demo session is gone. Start it again from the guide.' }
  if (answered) return { tone: 'ok', text: 'That’s it — your agent asked, you decided.' }
  if (session.phase === 'Failed') return { tone: 'error', text: `The demo could not start${session.failureReason ? `: ${session.failureReason}` : '.'} You can skip this step.` }
  if (session.phase === 'Pending' || !session.phase) return { tone: 'muted', text: 'Your demo agent is starting — this usually takes about 30 seconds.' }
  if (kind === 'browser') {
    return (session.browser?.phase || 'Stopped') === 'Running'
      ? { tone: 'ok', text: 'The browser is open: watch it in the Browser pane. You can click into it at any time.' }
      : { tone: 'muted', text: 'Your demo agent is opening its browser. The Browser pane appears as soon as it is ready.' }
  }
  if (asked) return { tone: 'warn', text: 'Your agent asked you something. Answer it under Needs you on Home.' }
  return { tone: 'muted', text: 'Your agent is introducing itself. Its question will appear under Needs you on Home.' }
}

// The parts of a handed-over task still to be filled in: "[product]", "[2–3 shops]". A scheduled
// task started with them would run every weekday on the literal placeholder.
export function placeholdersIn(text) { return [...new Set(String(text || '').match(/\[[^\]\n]{1,80}\]/g) || [])] }
