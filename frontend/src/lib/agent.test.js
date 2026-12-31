import { describe, expect, it } from 'vitest'
import {
  accountShortLabel, agentOptions, agentPayload, authOptions, credentialReadiness, defaultAgentForm, defaultBilling, defaultPolicy,
  filterAgentOptions, gitPatDefaults, gitPatHosts, gitPatIdsChange, gitPatIdsPayload, gitPatName, gitPatOptions,
  gitPatSelectionFor,
  needsOpenClawApiKeySource, openClawApiKeySourceOptions, policyFromForm, policyPayload,
  customEndpointProtocol, supportsCustomEndpoint
} from './agent.js'

/// Sessions on a self-hosted model server (docs/custom-model-endpoints.md).
describe('custom model endpoint', () => {
  it('is offered only for the agents the backend accepts it for', () => {
    for (const agent of ['Claude', 'Codex', 'OpenCode']) {
      expect(supportsCustomEndpoint(agent)).toBe(true)
      expect(authOptions(agent).map(option => option.value)).toContain('CustomEndpoint')
    }
    for (const agent of ['Cursor', 'OpenClaw']) {
      expect(supportsCustomEndpoint(agent)).toBe(false)
      expect(authOptions(agent).map(option => option.value)).not.toContain('CustomEndpoint')
    }
  })

  it('names the wire protocol each agent needs, since "OpenAI-compatible" is not enough', () => {
    expect(customEndpointProtocol('Claude')).toContain('/v1/messages')
    expect(customEndpointProtocol('Codex')).toContain('/v1/responses')
    expect(customEndpointProtocol('Codex')).toContain('/v1/chat/completions alone will not work')
    expect(customEndpointProtocol('OpenCode')).toContain('/v1/chat/completions')
  })

  it('sends the endpoint only with its mode, trimmed', () => {
    const form = { agent: 'Codex', authMode: 'CustomEndpoint', modelEndpointUrl: ' https://llm.example.com/v1 ', modelName: ' m1 ' }
    expect(agentPayload(form)).toEqual({ agent: 'Codex', authMode: 'CustomEndpoint', modelEndpointUrl: 'https://llm.example.com/v1', modelName: 'm1' })
    expect(agentPayload({ ...form, authMode: 'ApiKey' })).toEqual({ agent: 'Codex', authMode: 'ApiKey', modelName: 'm1' })
    expect(defaultAgentForm({ agent: 'Claude', authMode: 'CustomEndpoint', modelEndpointUrl: 'https://llm.example.com/v1', modelName: 'm1' }))
      .toMatchObject({ modelEndpointUrl: 'https://llm.example.com/v1', modelName: 'm1' })
  })

  it('is ready without a stored key, and says the first turn is slow', () => {
    expect(credentialReadiness('Claude', 'CustomEndpoint', 'Autonomous', {})).toMatchObject({ ready: true })
    expect(credentialReadiness('Claude', 'CustomEndpoint', 'Autonomous', {}).text).toContain('without auth')
    expect(credentialReadiness('Codex', 'CustomEndpoint', 'Interactive', { customEndpointApiKey: true }).text).toContain('minutes')
  })
})

/// A session's git token selection (docs/credential-scopes.md): null = every stored token,
/// including later ones; a list = exactly these; '*' = back to all on an update.
describe('git PAT selection helpers', () => {
  const two = [{ id: 'a', kind: 'gitlab', host: 'gitlab.example.com' }, { id: 'b', kind: 'github', host: 'github.com' }]

  it('reads the options from the credential status and ticks a session\'s selection', () => {
    expect(gitPatOptions({ gitPats: two })).toEqual(two)
    expect(gitPatOptions({})).toEqual([])
    expect(gitPatOptions(null)).toEqual([])
    expect(gitPatSelectionFor(null, two)).toEqual(['a', 'b'])
    expect(gitPatSelectionFor(['b', 'gone'], two)).toEqual(['b'])
    expect(gitPatSelectionFor([], two)).toEqual([])
  })

  it('sends null for "every token" on create and the ids otherwise', () => {
    expect(gitPatIdsPayload(['a', 'b'], two)).toBeNull()
    expect(gitPatIdsPayload(['b'], two)).toEqual(['b'])
    expect(gitPatIdsPayload([], two)).toEqual([])
    // Nothing stored: nothing to choose, so nothing is sent.
    expect(gitPatIdsPayload([], [])).toBeNull()
  })

  it('sends an edit only when the selection changed, and the wildcard to go back to all', () => {
    expect(gitPatIdsChange(['a', 'b'], two, null)).toEqual({})
    expect(gitPatIdsChange(['a'], two, null)).toEqual({ gitPatIds: ['a'] })
    expect(gitPatIdsChange(['a'], two, ['a'])).toEqual({})
    expect(gitPatIdsChange(['a', 'b'], two, ['a'])).toEqual({ gitPatIds: ['*'] })
    expect(gitPatIdsChange([], two, ['a'])).toEqual({ gitPatIds: [] })
    expect(gitPatIdsChange([], two, [])).toEqual({})
    expect(gitPatIdsChange([], [], ['a'])).toEqual({})
  })
})

describe('agent session helpers', () => {
  it('defaults new sessions to Claude subscription', () => {
    expect(defaultAgentForm()).toMatchObject({ agent: 'Claude', authMode: 'Subscription' })
  })

  it('includes OpenClaw and OpenCode in agent options', () => {
    expect(agentOptions.map(option => option.value)).toEqual(['Claude', 'Codex', 'Cursor', 'OpenClaw', 'OpenCode'])
  })

  it('filterAgentOptions keeps every agent when the allowlist is empty or missing', () => {
    expect(filterAgentOptions([])).toEqual(agentOptions)
    expect(filterAgentOptions(null)).toEqual(agentOptions)
    expect(filterAgentOptions(undefined)).toEqual(agentOptions)
  })

  it('filterAgentOptions keeps only allowlisted agents in catalog order', () => {
    expect(filterAgentOptions(['OpenClaw', 'Claude']).map(option => option.value)).toEqual(['Claude', 'OpenClaw'])
  })

  it('filterAgentOptions can keep a current agent that is no longer allowlisted', () => {
    expect(filterAgentOptions(['Claude'], { include: 'OpenClaw' }).map(option => option.value))
      .toEqual(['Claude', 'OpenClaw'])
  })

  it('offers both public agents and auth modes without Auto', () => {
    expect(agentOptions.map(option => option.value)).toEqual(['Claude', 'Codex', 'Cursor', 'OpenClaw', 'OpenCode'])
    expect(authOptions('Codex').map(option => option.value)).toEqual(['Subscription', 'ApiKey', 'CustomEndpoint'])
    expect(authOptions('Cursor').map(option => option.value)).toEqual(['Subscription', 'ApiKey'])
    expect(authOptions('OpenClaw').map(option => option.value)).toEqual(['Subscription', 'ApiKey'])
  })

  it('offers Auto only for an existing migrated Claude Auto session', () => {
    expect(authOptions('Claude', 'Auto').map(option => option.value)).toEqual(['Auto', 'Subscription', 'ApiKey', 'CustomEndpoint'])
    expect(authOptions('Codex', 'Auto').map(option => option.value)).not.toContain('Auto')
    expect(authOptions('Cursor', 'Auto').map(option => option.value)).not.toContain('Auto')
    expect(authOptions('OpenClaw', 'Auto').map(option => option.value)).not.toContain('Auto')
  })

  it('exposes Anthropic/OpenAI/Cursor API key sources for OpenClaw', () => {
    expect(openClawApiKeySourceOptions.map(option => option.value)).toEqual(['Anthropic', 'OpenAI', 'Cursor'])
    expect(needsOpenClawApiKeySource('OpenClaw', 'ApiKey')).toBe(true)
    expect(needsOpenClawApiKeySource('OpenClaw', 'Subscription')).toBe(false)
    expect(needsOpenClawApiKeySource('Claude', 'ApiKey')).toBe(false)
  })

  it('includes openClawApiKeySource in payloads only for OpenClaw ApiKey', () => {
    expect(agentPayload({ agent: 'OpenClaw', authMode: 'ApiKey', openClawApiKeySource: 'OpenAI' }))
      .toEqual({ agent: 'OpenClaw', authMode: 'ApiKey', openClawApiKeySource: 'OpenAI' })
    expect(agentPayload({ agent: 'OpenClaw', authMode: 'Subscription', openClawApiKeySource: 'Anthropic' }))
      .toEqual({ agent: 'OpenClaw', authMode: 'Subscription' })
    expect(agentPayload({ agent: 'Claude', authMode: 'ApiKey', openClawApiKeySource: 'Anthropic' }))
      .toEqual({ agent: 'Claude', authMode: 'ApiKey', modelName: '' })
  })

  it('preserves openClawApiKeySource when loading an existing form', () => {
    expect(defaultAgentForm({
      agent: 'OpenClaw', authMode: 'ApiKey', openClawApiKeySource: 'Cursor'
    })).toMatchObject({
      agent: 'OpenClaw', authMode: 'ApiKey', openClawApiKeySource: 'Cursor'
    })
  })

  it('uses provider-aware Codex command defaults', () => {
    expect(defaultPolicy('Codex').allowedCommands).toEqual(expect.arrayContaining(['git status', 'npm test', 'dotnet test']))
  })

  it('uses Cursor permission token defaults and empty commands', () => {
    expect(defaultPolicy('Cursor')).toMatchObject({
      allowedTools: expect.arrayContaining(['Read(**)']),
      allowedMcpTools: [],
      allowedCommands: []
    })
    expect(defaultPolicy('Cursor').allowedTools).toEqual(
      expect.arrayContaining([expect.stringMatching(/^Shell\(/), expect.stringMatching(/^Write\(/)])
    )
  })

  it('parses newline-oriented policy, trims entries, and removes duplicates', () => {
    expect(policyPayload({
      allowedToolsRaw: 'Read\n Edit \nRead',
      allowedMcpToolsRaw: 'mcp__docs__search\r\nmcp__docs__*\nmcp__docs__search',
      allowedCommandsRaw: 'git status\n npm test\ngit status'
    })).toEqual({
      allowedTools: ['Read', 'Edit'],
      allowedMcpTools: ['mcp__docs__search', 'mcp__docs__*'],
      allowedCommands: ['git status', 'npm test']
    })
  })

  it('parses form policy without Cursor force-empty commands for untouched checks', () => {
    const form = {
      agent: 'Cursor',
      allowedToolsRaw: 'Read\nEdit',
      allowedMcpToolsRaw: '',
      allowedCommandsRaw: 'git status\nnpm test\ndotnet test'
    }
    expect(policyFromForm(form)).toEqual({
      allowedTools: ['Read', 'Edit'],
      allowedMcpTools: [],
      allowedCommands: ['git status', 'npm test', 'dotnet test']
    })
    expect(policyPayload(form)).toEqual({
      allowedTools: ['Read', 'Edit'],
      allowedMcpTools: [],
      allowedCommands: []
    })
  })

  it('preserves structured policy values without filling empty categories from legacy data', () => {
    expect(defaultAgentForm({
      agent: 'Claude', authMode: 'Auto',
      allowedTools: ['Read'],
      policy: { allowedTools: [], allowedMcpTools: ['mcp__git__*'], allowedCommands: ['git status'] }
    })).toMatchObject({
      agent: 'Claude', authMode: 'Auto',
      allowedToolsRaw: '',
      allowedMcpToolsRaw: 'mcp__git__*',
      allowedCommandsRaw: 'git status'
    })
  })

  it('uses legacy allowed tools only when structured policy is absent', () => {
    expect(defaultAgentForm({ agent: 'Claude', authMode: 'Auto', allowedTools: ['Read'], policy: null }))
      .toMatchObject({ allowedToolsRaw: 'Read', allowedMcpToolsRaw: '', allowedCommandsRaw: '' })
  })

  it('preserves an explicitly empty structured policy as default deny', () => {
    expect(defaultAgentForm({
      agent: 'Codex', authMode: 'ApiKey',
      policy: { allowedTools: [], allowedMcpTools: [], allowedCommands: [] }
    })).toMatchObject({
      allowedToolsRaw: '',
      allowedMcpToolsRaw: '',
      allowedCommandsRaw: ''
    })
  })

  it.each([
    ['Claude', 'Subscription', 'Interactive', {}, null, false, 'start now and sign in'],
    ['Claude', 'Subscription', 'Autonomous', { claudeSubscription: true }, null, true, 'subscription login is stored'],
    ['Codex', 'Subscription', 'Scheduled', {}, null, false, 'sign in there first'],
    ['Cursor', 'Subscription', 'Interactive', {}, null, false, 'start now and sign in'],
    ['Cursor', 'Subscription', 'Autonomous', { cursorSubscription: true }, null, true, 'subscription login is stored'],
    ['OpenClaw', 'Subscription', 'Interactive', {}, null, false, 'start now and sign in'],
    ['OpenClaw', 'Subscription', 'Autonomous', { openclawSubscription: true }, null, true, 'subscription login is stored'],
    ['OpenClaw', 'Subscription', 'Scheduled', {}, null, false, 'sign in there first'],
    ['Claude', 'ApiKey', 'Autonomous', { anthropicApiKey: true }, null, true, 'Anthropic API key is stored'],
    ['Codex', 'ApiKey', 'Interactive', {}, null, false, 'Add it in Credentials'],
    ['Cursor', 'ApiKey', 'Autonomous', { cursorApiKey: true }, null, true, 'Cursor API key is stored'],
    ['Cursor', 'ApiKey', 'Interactive', {}, null, false, 'Add it in Credentials'],
    ['OpenClaw', 'ApiKey', 'Autonomous', { anthropicApiKey: true }, 'Anthropic', true, 'Anthropic API key is stored'],
    ['OpenClaw', 'ApiKey', 'Autonomous', { openAiApiKey: true }, 'OpenAI', true, 'OpenAI API key is stored'],
    ['OpenClaw', 'ApiKey', 'Interactive', { cursorApiKey: true }, 'Cursor', true, 'Cursor API key is stored'],
    ['OpenClaw', 'ApiKey', 'Autonomous', {}, 'OpenAI', false, 'Add it in Credentials']
  ])('reports credential readiness for %s %s %s', (agent, authMode, mode, status, source, ready, text) => {
    expect(credentialReadiness(agent, authMode, mode, status, source)).toMatchObject({ ready })
    expect(credentialReadiness(agent, authMode, mode, status, source).text).toContain(text)
  })

  it('uses Claude-like policy defaults for OpenClaw', () => {
    expect(defaultPolicy('OpenClaw')).toEqual(defaultPolicy('Claude'))
  })

  it('uses Codex-shaped policy defaults for OpenCode', () => {
    expect(defaultPolicy('OpenCode')).toEqual({
      allowedTools: ['Read', 'Edit', 'Glob', 'Grep'],
      allowedMcpTools: [],
      allowedCommands: ['git status', 'npm test']
    })
    expect(policyPayload({ agent: 'OpenCode', allowedToolsRaw: 'Read', allowedMcpToolsRaw: '', allowedCommandsRaw: 'git status' }))
      .toEqual({ allowedTools: ['Read'], allowedMcpTools: [], allowedCommands: ['git status'] })
  })

  it('checks the OpenCode key and login for OpenCode sessions', () => {
    expect(credentialReadiness('OpenCode', 'ApiKey', 'Autonomous', { openCodeApiKey: true }).ready).toBe(true)
    expect(credentialReadiness('OpenCode', 'ApiKey', 'Autonomous', { anthropicApiKey: true }))
      .toMatchObject({ ready: false, text: expect.stringContaining('No OpenCode API key') })
    expect(credentialReadiness('OpenCode', 'Subscription', 'Autonomous', { opencodeSubscription: true }).ready).toBe(true)
    expect(credentialReadiness('OpenCode', 'Subscription', 'Interactive', {}).text).toContain('sign in inside the session')
    expect(agentPayload({ agent: 'OpenCode', authMode: 'ApiKey' })).toEqual({ agent: 'OpenCode', authMode: 'ApiKey', modelName: '' })
  })
})

/// Several tokens for one host (issue #132): one choice per host, the host's default unless the
/// session picks another.
describe('defaultBilling', () => {
  const none = { claudeSubscription: false, codexSubscription: false, cursorSubscription: false, openclawSubscription: false, opencodeSubscription: false }
  it.each([
    ['Claude', {}, { authMode: 'Subscription' }],
    ['Claude', { anthropicApiKey: true }, { authMode: 'ApiKey' }],
    // A key costs money per use: a stored login always wins.
    ['Claude', { anthropicApiKey: true, claudeSubscription: true }, { authMode: 'Subscription' }],
    // The key of another provider, or of an own endpoint, does not help.
    ['Codex', { anthropicApiKey: true, customEndpointApiKey: true }, { authMode: 'Subscription' }],
    ['OpenCode', { openCodeApiKey: true }, { authMode: 'ApiKey' }],
    ['OpenClaw', { cursorApiKey: true }, { authMode: 'ApiKey', openClawApiKeySource: 'Cursor' }],
    ['OpenClaw', { cursorApiKey: true, openclawSubscription: true }, { authMode: 'Subscription' }]
  ])('selects for %s with %j', (agent, status, expected) => {
    expect(defaultBilling(agent, { ...none, ...status })).toEqual(expected)
  })
  it('never selects a key while it is not known that no login is stored', () => {
    const keys = { anthropicApiKey: true, openAiApiKey: true, cursorApiKey: true, openCodeApiKey: true }
    for (const agent of ['Claude', 'Codex', 'Cursor', 'OpenClaw', 'OpenCode']) {
      expect(defaultBilling(agent, keys)).toEqual({ authMode: 'Subscription' })
      expect(defaultBilling(agent, { ...none, ...keys }).authMode).toBe('ApiKey')
      expect(defaultBilling(agent, { ...none, ...keys }, { [agent]: [{ id: 'one' }] })).toEqual({ authMode: 'Subscription' })
    }
  })
})

describe('git PAT selection with several tokens per host', () => {
  const tokens = [
    { id: 'p', kind: 'gitlab', host: 'gitlab.example.com', label: 'personal', isDefault: true },
    { id: 'g', kind: 'gitlab', host: 'gitlab.example.com', label: 'group: platform', isDefault: false },
    { id: 'h', kind: 'github', host: 'github.com', isDefault: true }
  ]

  it('groups by host and starts a session without a choice on each default', () => {
    expect(gitPatHosts(tokens).map(group => [group.host, group.tokens.map(pat => pat.id)]))
      .toEqual([['gitlab.example.com', ['p', 'g']], ['github.com', ['h']]])
    expect(gitPatDefaults(tokens)).toEqual(['p', 'h'])
    expect(gitPatSelectionFor(null, tokens)).toEqual(['p', 'h'])
    // A stored list with two for one host (an older backend) still shows one per host.
    expect(gitPatSelectionFor(['g', 'p'], tokens)).toEqual(['p'])
    expect(gitPatName(tokens[1])).toBe('group: platform')
    expect(gitPatName(tokens[2])).toBe('github.com')
  })

  it('sends null while every host is on its default and the ids once one is not', () => {
    expect(gitPatIdsPayload(['p', 'h'], tokens)).toBeNull()
    expect(gitPatIdsPayload(['g', 'h'], tokens)).toEqual(['g', 'h'])
    expect(gitPatIdsChange(['g', 'h'], tokens, null)).toEqual({ gitPatIds: ['g', 'h'] })
    expect(gitPatIdsChange(['p', 'h'], tokens, ['g'])).toEqual({ gitPatIds: ['*'] })
  })
})

describe('accountShortLabel', () => {
  const work = { id: 'w1', label: 'Work', email: 'firstname.lastname@your-org.example' }
  it('uses the name the person gave the login', () => {
    expect(accountShortLabel(work, [work])).toBe('Work')
  })
  it('falls back to the e-mail local part, then the id', () => {
    expect(accountShortLabel({ id: 'a1', label: '', email: 'me@example.com' })).toBe('me')
    expect(accountShortLabel({ id: 'a1' })).toBe('a1')
  })
  it('spells out logins that would otherwise read the same', () => {
    const other = { id: 'w2', label: 'Work', email: 'second@example.com' }
    expect(accountShortLabel(work, [work, other])).toBe('Work — firstname.lastname@your-org.example')
  })
})
