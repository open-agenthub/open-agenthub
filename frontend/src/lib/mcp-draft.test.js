import { describe, expect, it } from 'vitest'
import { configOf, createDraft, secretName, showForm, showJson, textOf, unchanged, untouched, validate } from './mcp-draft.js'

const stored = '{ "url": "https://a.example/mcp",  "type": "http", "headers": {"X-Key": "1"}, "x-own": [1, {"a": null}] }'

describe('a draft of an MCP entry', () => {
  it('sends a stored entry back as it was when only looked at, in either view', () => {
    const draft = createDraft({ name: 'a', text: stored })
    expect(textOf(draft)).toBe(stored)
    showJson(draft); expect(textOf(draft)).toBe(stored)
    showForm(draft); expect(textOf(draft)).toBe(stored)
  })

  it('keeps unknown fields when a known one changes', () => {
    const draft = createDraft({ name: 'a', text: stored })
    draft.form.url = 'https://b.example/mcp'
    expect(JSON.parse(textOf(draft))).toEqual({ ...JSON.parse(stored), url: 'https://b.example/mcp' })
  })

  it('loses nothing between form and JSON, not even what JSON has no place for', () => {
    const draft = createDraft()
    draft.form.via = 'command'
    Object.assign(draft.form, { command: 'npx', args: '-y\n@example/x', url: 'https://typed-before.example' })
    draft.form.env.push({ name: '', value: 'without a name yet' })
    showJson(draft)
    draft.json = draft.json.replace('npx', 'node')
    expect(showForm(draft, 'command')).toBe(true)
    expect(draft.form.command).toBe('node')
    expect(draft.form.env).toContainEqual({ name: '', value: 'without a name yet' })
    expect(draft.form.url).toBe('https://typed-before.example')
  })

  it('stays at JSON that cannot be read and keeps the text', () => {
    const draft = createDraft()
    showJson(draft)
    draft.json = '{ "url": '
    expect(showForm(draft, 'address')).toBe(false)
    expect([draft.view, draft.json]).toEqual(['json', '{ "url": '])
    expect(draft.errors.config).toContain('nothing is lost')
    expect(configOf(draft)).toBeUndefined()
  })

  it('opens a stored entry no form fits as JSON, unchanged', () => {
    for (const text of ['not json', '[1]', '{"command":"a","url":"https://a.example"}']) {
      const draft = createDraft({ name: 'a', text })
      expect([draft.view, draft.json]).toEqual(['json', text])
    }
  })

  it('names each mistake at its field', () => {
    const draft = createDraft({ name: 'a/b' })
    draft.form.url = 'ftp://a.example'
    draft.form.headers.push({ name: 'A', value: '1' }, { name: 'A', value: '2' }, { name: '', value: 'x' })
    expect(validate(draft)).toBe(false)
    expect(Object.keys(draft.errors)).toEqual(['name', 'url', 'headers.1', 'headers.2'])
    const old = createDraft({ name: 'a/b', text: stored })
    expect(validate(old)).toBe(true)
  })

  it('knows whether anything was entered', () => {
    const draft = createDraft()
    expect(untouched(draft)).toBe(true)
    draft.form.via = 'command'
    expect(untouched(draft)).toBe(true)
    draft.form.args = '-y'
    expect(untouched(draft)).toBe(false)
  })

  it('suggests a variable name for the secret', () => {
    expect(secretName('docs.example-1')).toBe('MCP_DOCS_EXAMPLE_1_TOKEN')
    expect(secretName('')).toBe('MCP_TOKEN')
  })

  it('accepts an address with a variable, and only that', () => {
    const errors = url => { const draft = createDraft({ name: 'a' }); draft.form.url = url; validate(draft); return draft.errors.url }
    for (const url of ['${DOCS_URL}', '${DOCS_URL}/mcp', 'https://${HOST}/mcp', 'https://a.example:${PORT}/mcp', 'https://a.example/${TEAM}']) expect(errors(url), url).toBeUndefined()
    for (const url of ['ftp://${HOST}', 'docs/${TEAM}', 'https://', '${', '']) expect(errors(url), url).toBeDefined()
  })

  it('opens an entry the form would say in another way as JSON, and gives it back as it was', () => {
    for (const text of ['{}', '{"x-own":1}', '{"url":"https://a.example","headers":{"":"v"}}', '{"command":"x","env":{" A ":"v"}}']) {
      const draft = createDraft({ name: 'a', text })
      expect([draft.view, textOf(draft), unchanged(draft)], text).toEqual(['json', text, true])
    }
  })

  it('knows a stored entry that nobody changed', () => {
    const draft = createDraft({ name: 'a', text: stored })
    showJson(draft); showForm(draft)
    expect(unchanged(draft)).toBe(true)
    draft.form.headers.push({ name: '', value: 'typed' }); expect(unchanged(draft)).toBe(false)
    draft.form.headers.pop(); expect(unchanged(draft)).toBe(true)
    draft.name = 'b'; expect(unchanged(draft)).toBe(false)
    const broken = createDraft({ name: 'a', text: 'not json' })
    broken.json = 'not json either'
    expect([unchanged(broken), textOf(broken)]).toEqual([false, 'not json either'])
    expect(unchanged(createDraft({ name: 'a', config: { command: 'x' } }))).toBe(false)
  })
})
