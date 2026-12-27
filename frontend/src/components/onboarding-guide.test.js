import { browserZone, formatNextRun } from '../lib/schedule.js'
// @vitest-environment happy-dom
import { mount, flushPromises } from '@vue/test-utils'
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../api.js', () => ({
  config: { gitEnabled: false, telegramEnabled: false, slackEnabled: false, signalEnabled: false, browserEnabled: true },
  api: {
    getCredentialStatus: vi.fn(), getAllowedAgents: vi.fn(), gitProviders: vi.fn(), listProviderAccounts: vi.fn(), sessionDefaults: vi.fn(),
    createSession: vi.fn(), deleteSession: vi.fn(), getOnboarding: vi.fn(), saveOnboarding: vi.fn()
  }
}))
import { api, config } from '../api.js'
import OnboardingGuide from './OnboardingGuide.vue'
import GuideReturnBar from './GuideReturnBar.vue'
import {
  STEPS, demoAccountOptions, demoPayload, demoStatus, emptyState, loadGuideState, pathProgress, saveGuideState, shouldAutoOpen,
  PROMPTS, SCHEDULED_PROMPTS, DEMO_AUTO_DELETE_SECONDS, TEMPLATES, GLOSSARY, EXAMPLE_RESULT, RUN_COST_TEXT, scheduleSummary, placeholdersIn, SCHEDULED_CADENCE
} from '../lib/onboarding.js'

beforeEach(() => {
  vi.mocked(api.getCredentialStatus).mockResolvedValue({})
  vi.mocked(api.getAllowedAgents).mockResolvedValue({ agents: [] })
  vi.mocked(api.gitProviders).mockResolvedValue([])
  vi.mocked(api.listProviderAccounts).mockResolvedValue({})
  vi.mocked(api.sessionDefaults).mockResolvedValue({ autoApprove: true })
  vi.mocked(api.createSession).mockReset()
  vi.mocked(api.deleteSession).mockReset()
  vi.mocked(api.getOnboarding).mockReset()
  vi.mocked(api.saveOnboarding).mockReset()
  Object.assign(config, { gitEnabled: false, telegramEnabled: false, browserEnabled: true })
  localStorage.clear()
  document.body.innerHTML = ''
})

const open = (props = {}) => mount(OnboardingGuide, { attachTo: document.body, props: { state: emptyState(), sessions: [], ...props } })
// The component emits the next state; feed it back as the app does.
async function follow(wrapper) {
  const updates = wrapper.emitted('update') || []
  if (updates.length) await wrapper.setProps({ state: updates.at(-1)[0] })
}
async function click(wrapper, selector) { await wrapper.get(selector).trigger('click'); await flushPromises(); await follow(wrapper) }
async function toStep(wrapper, path, heading) {
  await click(wrapper, `[data-guide-path="${path}"]`)
  for (let i = 0; i < 10 && !wrapper.get('#guide-heading').text().includes(heading); i++) await click(wrapper, '[data-guide-next]')
}

it.each(['empty', 'failed'])('does not offer sign-in or demos when the runtime agent response is %s', async result => {
  config.runtime = 'podman'
  try {
    if (result === 'failed') vi.mocked(api.getAllowedAgents).mockRejectedValueOnce(new Error('offline'))
    const wrapper = open()
    await click(wrapper, '[data-guide-path="assistant"]')
    expect(wrapper.find('[data-guide-signin]').exists()).toBe(false)
    expect(wrapper.get('[data-guide-no-agents]').text()).toContain(result === 'failed' ? 'Could not load' : 'No agents are available')
    for (let i = 0; i < 10 && !wrapper.find('[data-guide-demo]').exists(); i++) await click(wrapper, '[data-guide-next]')
    expect(wrapper.get('[data-guide-demo]').element.disabled).toBe(true)
    wrapper.unmount()
  } finally { delete config.runtime }
})

describe('when the guide opens by itself', () => {
  it('opens for a new user without own sessions only', () => {
    expect(shouldAutoOpen({ stored: false, sessions: [] })).toBe(true)
    expect(shouldAutoOpen({ stored: false, sessions: [{ id: 's', accessRole: 'Viewer' }] })).toBe(true)
    expect(shouldAutoOpen({ stored: false, sessions: [{ id: 's' }] })).toBe(false)
    expect(shouldAutoOpen({ stored: true, sessions: [] })).toBe(false)
  })

  it('reads 204 as a first visit, falls back to the browser on an older backend and never guesses on an outage', async () => {
    vi.mocked(api.getOnboarding).mockResolvedValueOnce(null)
    expect((await loadGuideState()).stored).toBe(false)
    vi.mocked(api.getOnboarding).mockRejectedValueOnce(Object.assign(new Error('404'), { status: 404 }))
    expect((await loadGuideState()).stored).toBe(false)
    vi.mocked(api.saveOnboarding).mockRejectedValueOnce(new Error('offline'))
    await saveGuideState({ ...emptyState(), path: 'browser' })
    vi.mocked(api.getOnboarding).mockRejectedValueOnce(Object.assign(new Error('404'), { status: 404 }))
    expect(await loadGuideState()).toMatchObject({ stored: true, state: { path: 'browser' } })
    localStorage.clear()
    vi.mocked(api.getOnboarding).mockRejectedValueOnce(Object.assign(new Error('502'), { status: 502 }))
    expect((await loadGuideState()).stored).toBe(true)
  })
})

describe('the guide', () => {
  it('can be skipped; Escape skips only from the first screen', async () => {
    const wrapper = open()
    await click(wrapper, '[data-guide-skip]')
    expect(wrapper.emitted('update')[0][0].dismissedAt).toBeTruthy()
    expect(wrapper.emitted('close')).toBeTruthy()
    const other = open()
    await other.get('[data-onboarding-guide]').trigger('keydown', { key: 'Escape' })
    expect(other.emitted('close')).toBeTruthy()
    const deeper = open({ resume: { path: 'build', step: 'session' } })
    await deeper.get('[data-onboarding-guide]').trigger('keydown', { key: 'Escape' })
    expect(deeper.emitted('close')).toBeFalsy()
  })

  it('lists the goals as buttons inside list items', () => {
    const wrapper = open()
    expect(wrapper.findAll('ul.paths > li > button[data-guide-path]')).toHaveLength(3)
    expect(wrapper.find('[role="listitem"]').exists()).toBe(false)
  })

  it('walks the build path to the first task and hands it to New session, with a way out for people without code', async () => {
    const wrapper = open()
    await click(wrapper, '[data-guide-path="build"]')
    expect(wrapper.text()).toContain('Choose one account. You’ll sign in when your first session opens.')
    await click(wrapper, '[data-guide-next]')
    expect(wrapper.text()).toContain('the folder with your app’s code')
    expect(wrapper.get('[data-guide-token-guide]').attributes('href')).toContain('/docs/git')
    expect(wrapper.find('[data-guide-other-goal]').exists()).toBe(true)
    await click(wrapper, '[data-guide-next]')
    expect(wrapper.text()).toContain('It does not hold changes back')
    await click(wrapper, '[data-guide-next]')
    expect(wrapper.get('[data-guide-prompt]').text()).toBe(PROMPTS.build)
    await click(wrapper, '[data-guide-use-prompt]')
    expect(wrapper.emitted('new')[0][0]).toEqual({ prompt: PROMPTS.build, mode: 'Interactive', path: 'build', step: 'outcome' })
    await click(wrapper, '[data-guide-continue]')
    expect(wrapper.get('#guide-heading').text()).toContain('team')
  })

  it('offers a scheduled task with the cost per run', async () => {
    const wrapper = open()
    await toStep(wrapper, 'browser', 'Make it regular')
    expect(wrapper.text()).toContain(RUN_COST_TEXT)
    // Advice, task text and the form agree: the browser task runs every Monday.
    expect(SCHEDULED_PROMPTS.browser).toMatch(/^Every Monday/)
    expect(wrapper.get('[data-guide-schedule-local]').text()).toBe(scheduleSummary(SCHEDULED_CADENCE.browser).line)
    await click(wrapper, '[data-guide-scheduled-task]')
    expect(wrapper.emitted('new')[0][0]).toMatchObject({ prompt: SCHEDULED_PROMPTS.browser, mode: 'Scheduled', title: 'Weekly comparison',
      schedule: scheduleSummary(SCHEDULED_CADENCE.browser).cron })
    const assistant = open()
    await toStep(assistant, 'assistant', 'Make it regular')
    expect(SCHEDULED_PROMPTS.assistant).toMatch(/^Every weekday/)
    await click(assistant, '[data-guide-scheduled-task]')
    expect(assistant.emitted('new')[0][0]).toMatchObject({ schedule: '0 8 * * 1-5' })
    expect(assistant.get('[data-guide-answer-search]').text()).toContain('All sessions')
  })

  it('promises no Auto approve default before the defaults have loaded', async () => {
    let release
    vi.mocked(api.sessionDefaults).mockReturnValue(new Promise(r => { release = r }))
    const wrapper = open()
    await wrapper.get('[data-guide-template-weekday="office"]').setValue(true)
    expect(wrapper.get('[data-guide-schedule-auto-approve]').text()).toBe('…')
    release({ autoApprove: false }); await flushPromises()
    expect(wrapper.get('[data-guide-schedule-auto-approve]').text()).toBe('off')
  })

  it('shows a connected sign-in as done and offers only the allowed agents', async () => {
    vi.mocked(api.getCredentialStatus).mockResolvedValue({ claudeSubscription: true })
    vi.mocked(api.getAllowedAgents).mockResolvedValue({ agents: ['Claude', 'Cursor'] })
    const wrapper = open()
    await flushPromises()
    await click(wrapper, '[data-guide-path="assistant"]')
    expect(wrapper.get('[data-guide-signin="Claude"]').text()).toContain('Signed in')
    expect(wrapper.find('[data-guide-signin="Codex"]').exists()).toBe(false)
    // The preview is a picture of the session's card, not a control.
    expect(wrapper.find('.preview-card button, .preview-card a').exists()).toBe(false)
  })

  it('explains the browser demo instead of offering it where the instance has no browser', async () => {
    config.browserEnabled = false
    const wrapper = open()
    await toStep(wrapper, 'browser', 'See it live')
    expect(wrapper.find('[data-guide-no-browser]').exists()).toBe(true)
    expect(wrapper.find('[data-guide-demo]').exists()).toBe(false)
  })

  it('starts a demo only after the cost note, with the chosen account, billing and auto-approve', async () => {
    vi.mocked(api.getCredentialStatus).mockResolvedValue({ openAiApiKey: true, codexSubscription: true })
    vi.mocked(api.getAllowedAgents).mockResolvedValue({ agents: ['Codex'] })
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ Codex: [{ id: 'acc1', label: 'Work', isDefault: true }] })
    vi.mocked(api.createSession).mockResolvedValue({ id: 'demo-1' })
    const wrapper = open()
    await flushPromises()
    await toStep(wrapper, 'browser', 'See it live')
    await click(wrapper, '[data-guide-demo="browser"]')
    const box = wrapper.get('[data-guide-demo-confirm]')
    expect(document.activeElement).toBe(box.element)
    expect(box.text()).toContain('counts against your plan')
    expect(box.findAll('[data-guide-demo-account]')).toHaveLength(2)
    expect(box.text()).not.toContain('Claude')
    expect(box.get('[data-guide-demo-auto-approve]').element.checked).toBe(true)
    // Escape closes the confirmation, returns focus and leaves the guide open.
    await wrapper.get('[data-onboarding-guide]').trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(wrapper.find('[data-guide-demo-confirm]').exists()).toBe(false)
    expect(document.activeElement).toBe(wrapper.get('[data-guide-demo="browser"]').element)
    expect(wrapper.emitted('close')).toBeFalsy()
    expect(api.createSession).not.toHaveBeenCalled()
    await click(wrapper, '[data-guide-demo="browser"]')
    await wrapper.findAll('[data-guide-demo-account]')[1].setValue()
    expect(wrapper.get('[data-guide-demo-confirm]').text()).toContain('billed per use')
    await wrapper.get('[data-guide-demo-auto-approve]').setValue(false)
    await click(wrapper, '[data-guide-demo-start]')
    expect(api.createSession).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Demo · Browser', mode: 'Interactive', uiMode: 'terminal', agent: 'Codex', authMode: 'ApiKey', autoApprove: false,
      autoDeleteAfterSeconds: DEMO_AUTO_DELETE_SECONDS, autoDeleteFrom: 'lastActivity'
    }))
    expect(wrapper.emitted('demo-started')[0][0]).toEqual({ id: 'demo-1', kind: 'browser', path: 'browser', step: 'browser-demo' })
    expect(wrapper.props('state').demoSessionIds).toEqual(['demo-1'])
  })

  it('follows the demo session’s real state instead of announcing success', async () => {
    const state = { ...emptyState(), demoSessionIds: ['d1'] }
    const session = { id: 'd1', title: 'Demo · Browser', phase: 'Pending', browser: { phase: 'Stopped' } }
    const wrapper = open({ state, resume: { path: 'browser', step: 'browser-demo' }, sessions: [session] })
    await flushPromises()
    expect(wrapper.get('[data-guide-demo-running]').text()).toContain('about 30 seconds')
    await wrapper.setProps({ sessions: [{ ...session, phase: 'Running' }] })
    expect(wrapper.get('[data-guide-demo-running]').text()).toContain('opening its browser')
    await wrapper.setProps({ sessions: [{ ...session, phase: 'Running', browser: { phase: 'Running' } }] })
    expect(wrapper.get('[data-guide-demo-running]').text()).toContain('Browser pane')
    await wrapper.setProps({ sessions: [{ ...session, phase: 'Failed', failureReason: 'quota' }] })
    expect(wrapper.get('[data-guide-demo-running]').text()).toContain('could not start: quota')
  })

  it('puts instructions and cost above the team prompt, copy first, full text on request', async () => {
    const wrapper = open({ resume: { path: 'assistant', step: 'team' } })
    const note = wrapper.get('.prompt-box > p').element
    expect(note.textContent).toContain('costs add up')
    // The explanation comes before the button in the reading order.
    expect(note.compareDocumentPosition(wrapper.get('[data-guide-copy-team]').element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(wrapper.get('[data-guide-copy-team]').classes()).toContain('primary')
    expect(wrapper.get('[data-guide-team-prompt]').element.closest('details')).not.toBeNull()
    expect(PROMPTS.team).not.toMatch(/session_create|agent_send|decision_request|session_delete/)
    expect(PROMPTS.team).toMatch(/none, one or two/)
  })

  it('removes the demo sessions it started from the last screen', async () => {
    vi.mocked(api.deleteSession).mockResolvedValue(null)
    const state = { ...emptyState(), path: 'browser', demoSessionIds: ['demo-1', 'gone'] }
    const wrapper = open({ state, resume: { path: 'browser', step: 'team' }, sessions: [{ id: 'demo-1', title: 'Demo · Browser' }] })
    await flushPromises()
    expect(wrapper.get('[data-team-chart]').text()).toContain('Reviewer')
    await click(wrapper, '[data-guide-remove-demos]')
    expect(api.deleteSession).toHaveBeenCalledTimes(1)
    expect(api.deleteSession).toHaveBeenCalledWith('demo-1')
    expect(wrapper.props('state').demoSessionIds).toEqual([])
  })

  it('completes on Done from the last step', async () => {
    const wrapper = open({ resume: { path: 'assistant', step: 'team' } })
    await click(wrapper, '[data-guide-next]')
    expect(wrapper.props('state').completedAt).toBeTruthy()
    expect(wrapper.emitted('close')).toBeTruthy()
  })

  it('tells viewed from done on the goal cards', () => {
    expect(pathProgress({ done: ['goal'] }, 'build')).toBe(null)
    expect(pathProgress({ done: ['build:signin'] }, 'build')).toBe('viewed')
    expect(pathProgress({ done: ['build:signin', 'build:started'] }, 'build')).toBe('done')
    const wrapper = open({ state: { ...emptyState(), done: ['build:signin', 'assistant:team'] } })
    const chips = wrapper.findAll('[data-guide-progress]').map(c => c.text())
    // The assistant comes first (#700), then build.
    expect(chips).toEqual(['Done', 'Viewed'])
  })
})

describe('demo accounts', () => {
  it('lists each stored login and key of an allowed agent, with its billing', () => {
    const options = demoAccountOptions({ status: { anthropicApiKey: true }, accounts: { Claude: [{ id: 'a', label: 'Team' }, { id: 'b', label: 'Old', needsLogin: true }] }, allowed: ['Claude', 'Codex'] })
    expect(options.map(o => [o.agent, o.authMode, o.credentialId, o.billing])).toEqual([['Claude', 'Subscription', 'a', 'plan'], ['Claude', 'ApiKey', null, 'key']])
  })

  it('offers the allowed agents to sign in when nothing is stored — never Claude on a Codex-only instance', () => {
    expect(demoAccountOptions({ allowed: ['Codex'] }).map(o => [o.agent, o.billing])).toEqual([['Codex', 'signin']])
    expect(demoAccountOptions({ allowed: ['Claude', 'Codex'] }).map(o => o.agent)).toEqual(['Claude', 'Codex'])
    expect(demoAccountOptions({ allowed: [] })).toEqual([])
  })

  it('sends the chosen account', () => {
    expect(demoPayload('assistant', { agent: 'Claude', authMode: 'Subscription', credentialId: 'a' }, true)).toMatchObject({ agent: 'Claude', credentialId: 'a', autoApprove: true })
    expect(demoPayload('assistant', { agent: 'Codex', authMode: 'Subscription', credentialId: null }, false)).not.toHaveProperty('credentialId')
  })
})

describe('return bar over a demo session', () => {
  const resume = { kind: 'demo', demoKind: 'assistant', id: 'd1', path: 'assistant', step: 'assistant-demo' }
  it('speaks in words while the agent starts and explains auto-approve', () => {
    const bar = mount(GuideReturnBar, { props: { resume, onSession: true, session: { id: 'd1', phase: 'Pending', autoApprove: true } } })
    expect(bar.get('[data-guide-return-status]').text()).toContain('about 30 seconds')
    expect(bar.get('[data-guide-return-auto-approve]').text()).toContain('acts without asking')
  })
  it('points to Needs you once asked, and closes the loop once answered', async () => {
    const bar = mount(GuideReturnBar, { props: { resume: { ...resume, asked: true }, onSession: true, session: { id: 'd1', phase: 'Running' } } })
    expect(bar.find('[data-guide-return-home]').exists()).toBe(true)
    await bar.setProps({ resume: { ...resume, asked: true, answered: true } })
    expect(bar.text()).toContain('your agent asked, you decided')
    await bar.get('[data-guide-return-continue]').trigger('click')
    expect(bar.emitted('continue')).toBeTruthy()
  })
  it('maps a gone session to a plain sentence', () => {
    expect(demoStatus('browser', null).text).toContain('gone')
  })
})

describe('stored step names', () => {
  // The backend refuses any other character (OnboardingState.Validate); a name it refuses would
  // keep the progress in this browser only, without an error anywhere.
  it('fit the backend shape', () => {
    for (const [path, steps] of Object.entries(STEPS)) for (const step of [...steps, 'started', 'answered'])
      expect(`${path}:${step}`).toMatch(/^[A-Za-z0-9._:-]{1,64}$/)
  })
})

describe('ready-made tasks by job (#700)', () => {
  it('offers office, sales, research and personal tasks, each ending in what the agent must not do', () => {
    expect(TEMPLATES.map(t => t.job)).toEqual(['Office', 'Sales', 'Research', 'Personal'])
    for (const t of TEMPLATES) expect(t.prompt).toMatch(/Do not|do not/)
    const wrapper = open()
    expect(wrapper.findAll('[data-guide-template]')).toHaveLength(4)
    expect(wrapper.get('[data-guide-template="sales"] [data-guide-template-prompt]').text()).toBe(TEMPLATES[1].prompt)
  })

  it('hands a template to New session once, or every weekday at 8:00 local time in the browser zone', async () => {
    const wrapper = open()
    await click(wrapper, '[data-guide-template-start="research"]')
    expect(wrapper.emitted('new')[0][0]).toEqual({ prompt: TEMPLATES[2].prompt, title: TEMPLATES[2].title, mode: 'Interactive', schedule: '', path: null, step: 'goal', done: 'template:research' })
    expect(wrapper.get('[data-guide-template-start="research"]').text()).toBe('Edit this task')
    expect(wrapper.find('[data-guide-template-schedule-note]').exists()).toBe(false)
    // What a run costs is on the screen before anything is switched on.
    expect(wrapper.get('.templates').text()).toContain(RUN_COST_TEXT)
    // The person's own time first, the browser zone beside it.
    const label = wrapper.get('[data-guide-template="personal"] label').text()
    expect(label).toContain('Run on weekdays at 8:00 your time')
    expect(label).toContain(browserZone())
    await wrapper.get('[data-guide-template-weekday="personal"]').setValue(true)
    expect(wrapper.get('[data-guide-template-schedule-note]').text()).toContain('Scheduled runs work unattended')
    await click(wrapper, '[data-guide-template-start="personal"]')
    expect(wrapper.find('[data-guide-schedule-local]').exists()).toBe(false)
    expect(wrapper.emitted('new')[1][0]).toMatchObject({ mode: 'Scheduled', schedule: '0 8 * * 1-5', done: 'template:personal' })
    expect(wrapper.emitted('new')[1][0].scheduleHint).toBe(scheduleSummary().line)
  })

  it('warns that a scheduled run needs a saved sign-in, only when none is stored', async () => {
    const wrapper = open()
    await flushPromises()
    await wrapper.get('[data-guide-template-weekday="office"]').setValue(true)
    expect(wrapper.find('[data-guide-template-needs-login]').exists()).toBe(true)
    vi.mocked(api.getCredentialStatus).mockResolvedValue({ anthropicApiKey: true })
    const signedIn = open()
    await flushPromises()
    await signedIn.get('[data-guide-template-weekday="office"]').setValue(true)
    expect(signedIn.find('[data-guide-template-needs-login]').exists()).toBe(false)
  })

  it('marks a started template', async () => {
    const wrapper = open({ state: { ...emptyState(), done: ['template:office'] } })
    expect(wrapper.find('[data-guide-template="office"] [data-guide-template-started]').exists()).toBe(true)
    expect(wrapper.find('[data-guide-template="sales"] [data-guide-template-started]').exists()).toBe(false)
  })

  it('keeps Monday morning in the local zone', () => {
    expect(scheduleSummary().cron).toBe('0 8 * * 1-5')
    expect(scheduleSummary({ days: [1] }).cron).toBe('0 8 * * 1')
    expect(placeholdersIn('Check [product] at [2–3 shops], then [product].')).toEqual(['[product]', '[2–3 shops]'])
  })

  it('says where tomorrow’s answer is and opens Home', async () => {
    const wrapper = open()
    expect(wrapper.get('[data-guide-answer]').text()).toContain('What your agents are up to')
    await click(wrapper, '[data-guide-answer-home]')
    expect(wrapper.emitted('home')).toBeTruthy()
    const schedule = open()
    await toStep(schedule, 'assistant', 'Make it regular')
    expect(schedule.find('[data-guide-answer-home]').exists()).toBe(true)
  })
})

describe('suggested path and example result (#700)', () => {
  it('puts the work assistant first, marked as the suggestion', () => {
    const wrapper = open()
    const paths = wrapper.findAll('[data-guide-path]')
    expect(paths[0].attributes('data-guide-path')).toBe('assistant')
    expect(paths[0].find('[data-guide-suggested]').exists()).toBe(true)
    expect(wrapper.findAll('[data-guide-suggested]')).toHaveLength(1)
  })

  it('shows one finished comparison row, marked as an example, on the assistant’s first task', async () => {
    const wrapper = open()
    await toStep(wrapper, 'assistant', 'Your first real task')
    const example = wrapper.get('[data-guide-example-result]')
    expect(example.text()).toContain('example')
    expect(example.findAll('tbody td').map(td => td.text())).toEqual(EXAMPLE_RESULT.row)
    expect(example.findAll('tbody td').map(td => td.attributes('data-label'))).toEqual(EXAMPLE_RESULT.columns)
    const browser = open()
    await toStep(browser, 'browser', 'Your first real task')
    expect(browser.find('[data-guide-example-result]').exists()).toBe(false)
  })

  it('labels both times when viewing a schedule from another zone', () => {
    const next = '2026-03-30T06:00:00Z'
    const text = formatNextRun(next, 'Europe/Berlin', 'America/New_York')
    expect(text).toContain('08:00 (Europe/Berlin)')
    expect(text).toContain('02:00 your time')
    expect(formatNextRun(next, 'Europe/Berlin', 'Europe/Berlin')).not.toContain('your time')
  })
})

describe('glossary (#700)', () => {
  it('explains agent, session, project and Needs you where they first appear on a screen', async () => {
    const wrapper = open()
    expect(wrapper.findAll('[data-guide-template] [data-glossary]')).toHaveLength(0)
    const seen = new Set(wrapper.findAll('[data-glossary]').map(t => t.attributes('data-glossary')))
    await click(wrapper, '[data-guide-path="assistant"]')
    for (let i = 0; i < 8; i++) {
      wrapper.findAll('[data-glossary]').forEach(t => seen.add(t.attributes('data-glossary')))
      await click(wrapper, '[data-guide-next]')
      if (wrapper.emitted('close')) break
    }
    expect([...seen].sort()).toEqual(Object.keys(GLOSSARY).sort())
  })

  it('opens on click, says what the word means, and Escape closes it without skipping the guide', async () => {
    const wrapper = open()
    const term = wrapper.get('[data-glossary="agent"] button')
    expect(term.attributes('aria-expanded')).toBe('false')
    await term.trigger('click')
    expect(term.attributes('aria-expanded')).toBe('true')
    expect(wrapper.get('[data-glossary-pop]').text()).toContain(GLOSSARY.agent.text)
    // The live region exists before it opens, so a screen reader announces the text.
    expect(wrapper.get('[data-glossary="agent"] [role="status"]').exists()).toBe(true)
    term.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushPromises()
    expect(wrapper.find('[data-glossary-pop]').exists()).toBe(false)
    expect(wrapper.emitted('close')).toBeFalsy()
    // Closed, Escape on the first screen skips the guide as before.
    term.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushPromises()
    expect(wrapper.emitted('close')).toBeTruthy()
  })

  it('closes when the focus moves on (Enter, then Tab)', async () => {
    const wrapper = open()
    const term = wrapper.get('[data-glossary="agent"] button')
    await term.trigger('click')
    expect(wrapper.find('[data-glossary-pop]').exists()).toBe(true)
    const next = wrapper.get('[data-guide-template-start="office"]').element
    term.element.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: next }))
    await flushPromises()
    expect(wrapper.find('[data-glossary-pop]').exists()).toBe(false)
  })

  it('opens on mouse hover but not on a touch pointer, and closes on a click elsewhere', async () => {
    const wrapper = open()
    const root = wrapper.get('[data-glossary="agent"]')
    await root.trigger('pointerenter', { pointerType: 'touch' })
    expect(wrapper.find('[data-glossary-pop]').exists()).toBe(false)
    await root.trigger('pointerenter', { pointerType: 'mouse' })
    expect(wrapper.find('[data-glossary-pop]').exists()).toBe(true)
    await root.trigger('pointerleave', { pointerType: 'mouse' })
    expect(wrapper.find('[data-glossary-pop]').exists()).toBe(false)
    await root.get('button').trigger('click')
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    await flushPromises()
    expect(wrapper.find('[data-glossary-pop]').exists()).toBe(false)
  })
})
