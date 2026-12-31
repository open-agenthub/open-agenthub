import { describe, expect, it } from 'vitest'
import { newerModel } from './newer-model.js'
// What the pinned CLIs list (tests/NewerModelProof), marked as checked for the account: read
// without a login they are not, and the hub then shows no hint at all.
import lists from './fixtures/cli-model-lists.json'

const view = (agent, { selected = null, models = lists[agent].models, ...catalog } = {}) => ({
  freshness: 'fresh', selected, catalog: { state: 'ok', source: 'cli', verified: true, models, ...catalog }
})

describe('newer model of the same family, on the lists of the pinned CLIs', () => {
  it.each([
    ['claude', 'claude-opus-5-5', { id: 'opus', name: 'Opus 5.6' }],
    ['claude', 'claude-opus-5', { id: 'opus', name: 'Opus 5.6' }],
    ['claude', 'claude-fable-5-1', { id: 'fable', name: 'Fable 5.2' }],
    ['claude', 'claude-haiku-4-5-20251001', { id: 'haiku', name: 'Haiku 5.5' }],
    ['codex', 'gpt-6.1-sol', { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }],
    ['codex', 'gpt-5.6-luna', { id: 'gpt-6-luna', name: 'GPT-6-Luna' }],
    ['codex', 'gpt-5.6-terra', { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra' }],
    ['codex', 'gpt-6-astra', { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra' }]
  ])('%s: %s has a newer one', (agent, reported, expected) => {
    expect(newerModel(view(agent), reported)).toEqual(expected)
  })

  it.each([
    ['claude', 'claude-opus-5-6', 'already the newest'],
    ['claude', 'claude-opus-5-7', 'newer than the list'],
    ['claude', 'claude-opus-5-5-fast', 'a variant'],
    ['claude', 'claude-opus-5-5[1m]', 'a variant'],
    ['claude', 'claude-3-5-sonnet-20241022', 'another naming scheme'],
    ['claude', 'claude-unheard-1', 'an unknown family'],
    ['claude', 'gpt-6-sol', 'another vendor'],
    ['claude', 'opus', 'an alias without a version'],
    ['codex', 'gpt-6.2-sol', 'the newest of its family, though other families are ahead'],
    ['codex', 'gpt-5.5', 'no family in the name'],
    ['codex', 'gpt-6-preview', 'a preview'],
    ['opencode', 'opencode/ling-3.0-flash-fin-free', 'names that do not say what the version is'],
    ['opencode', 'anthropic/claude-opus-5', 'a provider prefix'],
    ['codex', null, 'nothing reported yet'],
    ['codex', '', 'nothing reported yet']
  ])('%s: %s gets no hint (%s)', (agent, reported) => {
    expect(newerModel(view(agent), reported)).toBeNull()
  })

  it('gives every model the lists contain a newer one of its own family, or none', () => {
    for (const agent of ['claude', 'codex']) for (const model of lists[agent].models) {
      const id = model.resolvedId || model.id
      const newer = newerModel(view(agent), id)
      if (newer) expect(newer.id.split('-').at(-1)).toBe(id.split('-').at(-1))
    }
  })

  it.each([
    ['a refused list', { state: 'fallback' }], ['a failed one', { state: 'error' }],
    ['a list not checked for the account', { verified: false }], ['an endpoint\'s own names', { source: 'endpoint' }],
    ['an empty list', { models: [] }]
  ])('takes no hint from %s', (_, catalog) => {
    expect(newerModel(view('claude', catalog), 'claude-opus-5-5')).toBeNull()
  })

  it('takes none without an answer from the hub', () => {
    expect(newerModel(null, 'claude-opus-5-5')).toBeNull()
    expect(newerModel({ freshness: 'unknown', catalog: null }, 'claude-opus-5-5')).toBeNull()
  })

  it('stays silent when the session was started on a 1M-context variant, which the report does not show', () => {
    expect(newerModel(view('claude', { selected: 'opus[1m]' }), 'claude-opus-5-5')).toBeNull()
    const models = [{ id: 'default', resolvedId: 'claude-opus-5-6[1m]', isDefault: true }, ...lists.claude.models.slice(1)]
    expect(newerModel(view('claude', { models }), 'claude-opus-5-5')).toBeNull()
    expect(newerModel(view('claude', { models, selected: 'claude-opus-5-5' }), 'claude-opus-5-5')?.id).toBe('opus')
  })

  it('does not offer what was chosen already, a preview, a variant or the CLI default entry', () => {
    expect(newerModel(view('claude', { selected: 'opus' }), 'claude-opus-5-5')).toBeNull()
    const only = extra => view('claude', { models: [extra] })
    expect(newerModel(only({ id: 'default', resolvedId: 'claude-opus-5-6', isDefault: true }), 'claude-opus-5-5')).toBeNull()
    expect(newerModel(only({ id: 'claude-opus-5-6', label: 'Opus 5.6 (Preview)' }), 'claude-opus-5-5')).toBeNull()
    expect(newerModel(only({ id: 'opus[1m]', resolvedId: 'claude-opus-5-6[1m]' }), 'claude-opus-5-5')).toBeNull()
  })

  it.each(['opus[1m]', 'opus-preview', 'opus-fast', 'anthropic/opus', 'anthropic/claude-opus-5-6', 'claude-opus-5-6[1m]', 'best', 'claude-opus-5-5'])(
    'checks the id a switch would send: no hint for %s', id => {
      const models = [{ id, label: 'Opus', resolvedId: 'claude-opus-5-6' }]
      expect(newerModel(view('claude', { models }), 'claude-opus-5-5')).toBeNull()
      // The plain alias beside it is still found.
      expect(newerModel(view('claude', { models: [...models, { id: 'opus', label: 'Opus', resolvedId: 'claude-opus-5-6' }] }), 'claude-opus-5-5')?.id).toBe('opus')
    })

  it('compares versions as numbers', () => {
    const models = [{ id: 'gpt-6.10-sol' }, { id: 'gpt-6.9-sol' }]
    expect(newerModel(view('codex', { models }), 'gpt-6.9-sol')).toEqual({ id: 'gpt-6.10-sol', name: 'gpt-6.10-sol' })
  })
})
