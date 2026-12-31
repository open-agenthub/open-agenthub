import { describe, expect, it } from 'vitest'
import { agentRows, codeRows, messageRows, replacedToken, toolRows } from './connections.js'

const by = (rows, id) => rows.find(row => row.id === id)
const login = (more = {}) => ({ id: 'a', label: 'Work', ...more })

describe('agents', () => {
  it('says what is stored, not that it works', () => {
    const rows = agentRows({ openAiApiKey: true }, { Claude: [login()] }, [])
    expect(by(rows, 'Claude')).toMatchObject({ state: 'on', text: 'Subscription sign-in stored', action: 'Manage' })
    expect(by(rows, 'Codex')).toMatchObject({ state: 'on', text: 'API key stored' })
    expect(by(rows, 'Cursor')).toMatchObject({ state: 'off', text: 'Not connected', action: 'Connect' })
    expect(by(rows, 'OpenClaw')).toMatchObject({ state: 'on', text: 'Uses your OpenAI API key' })
  })
  it('names a refused sign-in, but not as a fault while something else works', () => {
    const refused = login({ needsLogin: true })
    expect(by(agentRows({}, { Claude: [refused] }, []), 'Claude')).toMatchObject({ state: 'problem', text: 'The sign-in is no longer accepted' })
    expect(by(agentRows({ anthropicApiKey: true }, { Claude: [refused] }, []), 'Claude')).toMatchObject({ state: 'on', text: 'The sign-in is no longer accepted. API key stored' })
    expect(by(agentRows({}, { Claude: [login(), refused] }, []), 'Claude')).toMatchObject({ state: 'on', text: 'Subscription sign-in stored · 1 no longer accepted' })
  })
  it('counts accounts and names a reached limit', () => {
    const full = login({ isExhausted: true })
    expect(by(agentRows({}, { Claude: [login(), login()] }, []), 'Claude').text).toBe('2 subscription accounts')
    expect(by(agentRows({}, { Claude: [full, full] }, []), 'Claude').text).toBe('2 subscription accounts · all at limit')
    expect(by(agentRows({}, { Claude: [full] }, []), 'Claude').text).toBe('Subscription sign-in stored · at limit')
  })
  it('falls back to the status when the accounts are missing', () => {
    expect(by(agentRows({ claudeSubscription: true }, null, []), 'Claude').state).toBe('on')
  })
  it('does not call an agent "Not connected" when the hub could not be asked', () => {
    expect(agentRows(null, null, []).every(row => row.state === 'unknown' && row.text === 'Could not be loaded')).toBe(true)
  })
  it('lists only the agents this person may use', () => {
    expect(agentRows({}, {}, ['Codex']).map(row => row.id)).toEqual(['Codex'])
  })
})

describe('code', () => {
  const providers = [{ id: 'gh', displayName: 'GitHub', connected: true, username: 'alice' }, { id: 'gl', displayName: 'GitLab' }, { id: 'fj', displayName: 'Forge', connected: true, needsSignIn: true }]
  it('shows accounts, tokens and the key', () => {
    const rows = codeRows(providers, { gitPats: [{ id: '1', kind: 'gitlab', host: 'git.example.com', label: 'work' }], sshPrivateKey: true }, true)
    expect(rows.map(row => [row.name, row.state, row.text, row.action])).toEqual([
      ['GitHub', 'on', 'Connected as alice', 'Manage'],
      ['GitLab', 'off', 'Not connected', 'Connect'],
      ['Forge', 'problem', 'The sign-in is no longer accepted', 'Sign in again'],
      ['git.example.com', 'on', 'GitLab access token stored · work', 'Manage'],
      ['SSH key', 'on', 'Key stored', 'Manage']])
  })
  it('tells two tokens of one server apart by name', () => {
    const rows = codeRows([], { gitPats: [{ id: '1', kind: 'gitlab', host: 'git.example.com' }, { id: '2', kind: 'gitlab', host: 'git.example.com', label: 'work' }] }, false)
    expect(rows.map(row => row.label)).toEqual(['git.example.com, unlabelled', 'git.example.com, work'])
    expect(rows[0].text).toBe('GitLab access token stored · unlabelled')
  })
  it('keeps a failed request apart from an empty answer', () => {
    expect(codeRows(null, null, true).map(row => row.state)).toEqual(['unknown', 'unknown'])
    expect(codeRows([], {}, false)).toEqual([])
  })
  it('finds the token a new one would replace', () => {
    const status = { gitPats: [{ id: '1', host: 'git.example.com' }, { id: '2', host: 'labelled.example.com', label: 'x' }] }
    expect(replacedToken(status, ' GIT.example.com ').id).toBe('1')
    expect(replacedToken(status, 'labelled.example.com')).toBeNull()
    expect(replacedToken(null, 'git.example.com')).toBeNull()
  })
  it('compares labels as the hub does', () => {
    const stored = label => ({ gitPats: [{ id: '1', host: 'git.example.com', label }] })
    const same = (one, other) => [[one, other], [other, one]].map(([a, b]) => !!replacedToken(stored(a), 'git.example.com', b))
    for (const [one, other] of [['Work', 'wORK'], ['Σ', 'ς'], ['σ', 'ς'], ['Büro', 'BÜRO']]) expect(same(one, other), `${one} ${other}`).toEqual([true, true])
    for (const [one, other] of [['ß', 'ss'], ['ß', 'SS'], ['ı', 'i'], ['ſ', 's'], ['work', 'work2']]) expect(same(one, other), `${one} ${other}`).toEqual([false, false])
  })
})

describe('tools', () => {
  it('offers no button for the browser, which has no settings', () => {
    expect(by(toolRows([], true), 'browser')).toMatchObject({ state: 'on' })
    expect(by(toolRows([], false), 'browser')).toMatchObject({ state: 'off', text: 'Switched off on this hub' })
    expect(by(toolRows([], true), 'browser').action).toBeUndefined()
  })
  it('lists each server and the way to add one', () => {
    expect(toolRows([{ id: '7', name: 'search', description: 'Finds things' }], true).map(row => row.id)).toEqual(['browser', 'mcp-7', 'mcp-new'])
    expect(by(toolRows(null, true), 'mcp').state).toBe('unknown')
  })
})

describe('messages', () => {
  const on = { telegramEnabled: true, signalEnabled: true, slackEnabled: true }
  it('shows linked apps, and says when their messages are off', () => {
    const rows = messageRows({ telegram: { linked: true, enabled: true }, signal: { verified: true, enabled: false } }, { connected: true, enabled: true }, on)
    expect(rows.map(row => row.text)).toEqual(['Questions and approvals', 'Linked, but messages are switched off', 'Questions and approvals'])
  })
  it('asks for the confirmation a number still needs', () => {
    expect(by(messageRows({ telegram: {}, signal: { number: '+15551234567' } }, null, on), 'signal')).toMatchObject({ state: 'off', text: 'Number not confirmed yet', action: 'Confirm' })
  })
  it('does not call Slack "Not connected" when its messages are switched off', () => {
    expect(by(messageRows(null, { connected: false, enabled: false }, on), 'slack').text).toBe('Messages are switched off')
  })
  it('sends nobody to an empty pane for an app the hub does not have', () => {
    const rows = messageRows(null, null, {})
    expect(rows.map(row => row.action)).toEqual(['How to set up', 'How to set up', 'See edition'])
    expect(messageRows(null, null, on).every(row => row.state === 'unknown')).toBe(true)
  })
})
