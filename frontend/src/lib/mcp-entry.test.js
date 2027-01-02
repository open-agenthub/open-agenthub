import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { MAX_SNIPPET, cleanName, formObstacle, fromForm, nameFromUrl, otherFields, placeholderIn, placeholders, readSnippet, referenceIn, toForm, asksForInput, leftOutBecause } from './mcp-entry.js'

const require = createRequire(import.meta.url)
const strict = ['codex', 'cursor', 'openclaw'].map(agent => [agent, require(`../../../agent-runtime/${agent}/mcp-config.js`).convertMcp])

// The forms in which server READMEs print their configuration, with the names taken out.
const README = {
  'a whole file': ['{\n  "mcpServers": {\n    "files": {\n      "command": "npx",\n      "args": ["-y", "@example/server-files", "/path/to/dir"]\n    }\n  }\n}',
    [['files', { command: 'npx', args: ['-y', '@example/server-files', '/path/to/dir'] }]]],
  'a fenced block with a key': ['Add this:\n\n```json\n{"mcpServers":{"search":{"command":"npx","args":["-y","@example/search"],"env":{"SEARCH_API_KEY":"YOUR_API_KEY_HERE"}}}}\n```\nThen restart.',
    [['search', { command: 'npx', args: ['-y', '@example/search'], env: { SEARCH_API_KEY: 'YOUR_API_KEY_HERE' } }]]],
  'an address with a header': ['{"mcpServers":{"remote":{"type":"http","url":"https://mcp.example.com/mcp","headers":{"Authorization":"Bearer <token>"}}}}',
    [['remote', { type: 'http', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer <token>' } }]]],
  'an editor that says servers, with inputs': ['{"inputs":[{"type":"promptString","id":"key"}],"servers":{"issues":{"type":"http","url":"https://api.example.com/mcp/"}}}',
    [['issues', { type: 'http', url: 'https://api.example.com/mcp/' }]], ['inputs']],
  'an editor that nests it': ['{"mcp":{"servers":{"db":{"command":"docker","args":["run","-i","--rm","example/db"]}}},"theme":"dark"}',
    [['db', { command: 'docker', args: ['run', '-i', '--rm', 'example/db'] }]], ['theme']],
  'only the inside, with comments and a trailing comma': ['"weather": {\n  // see https://example.com/docs\n  "command": "uvx", /* or pipx */\n  "args": ["weather-mcp",],\n  "disabled": false,\n  "autoApprove": [],\n},',
    [['weather', { command: 'uvx', args: ['weather-mcp'], disabled: false, autoApprove: [] }]]],
  'one entry without a name': ['{"url":"https://docs.example.com/sse"}', [['example', { url: 'https://docs.example.com/sse' }]]],
  'another name for the address': ['{"mcpServers":{"pages":{"serverUrl":"https://pages.example.com/mcp"}}}', [['pages', { url: 'https://pages.example.com/mcp' }]]],
  'a plain address': ['  https://mcp.example.com/mcp \n', [['example', { type: 'http', url: 'https://mcp.example.com/mcp' }]]],
  'several, one of them not a server': ['{"mcpServers":{"a":{"command":"npx"},"b c":{"url":"https://b.example/mcp"},"note":"text"}}',
    [['a', { command: 'npx' }], ['b-c', { url: 'https://b.example/mcp' }]], ['note']]
}

describe('reading a pasted snippet', () => {
  it.each(Object.entries(README))('%s', (_, [text, servers, ignored = []]) => {
    const read = readSnippet(text)
    expect(read.error).toBe('')
    expect(read.servers.map(server => [server.name, server.config])).toEqual(servers)
    expect(read.ignored).toEqual(ignored)
  })

  it.each([['', ''], ['npx -y @example/server', 'could not be read'], ['{"mcpServers":{"a":{"command":', 'could not be read'], ['[1]', 'No MCP server'], ['"text"', 'No MCP server'],
    ['{"theme":"dark"}', 'No MCP server'], ['{"mcpServers":{}}', 'No MCP server'], ['x'.repeat(MAX_SNIPPET + 1), 'longer than 64,000']])('says why it takes nothing from %.40s', (text, reason) => {
    const read = readSnippet(text)
    expect(read.servers).toEqual([])
    expect(read.error).toContain(reason)
  })

  it('keeps slashes, commas and brackets inside of strings', () => {
    const config = { command: 'npx', args: ['--a=1,]', '// no comment', '/* nor this */', 'say \\"hi\\",}'] }
    expect(readSnippet(`{"mcpServers":{"a":${JSON.stringify(config)},},}`).servers[0].config).toEqual(config)
  })

  it('is not led astray by names that mean something to JavaScript', () => {
    const read = readSnippet('{"mcpServers":{"__proto__":{"command":"x","polluted":true},"constructor":{"command":"y"}}}')
    expect(read.servers.map(server => server.givenName)).toEqual(['__proto__', 'constructor'])
    expect({}.polluted).toBeUndefined()
  })

  it('stays quick on text made to be slow', () => {
    const started = performance.now()
    for (const text of ['{'.repeat(60_000), '"'.repeat(60_000), `{"a":${' '.repeat(60_000)}`, ','.repeat(60_000) + '}', '/*'.repeat(30_000), '```\n'.repeat(16_000), '['.repeat(30_000) + ','.repeat(29_000)]) readSnippet(text)
    expect(performance.now() - started).toBeLessThan(2000)
  })

  it('finds a name', () => {
    expect(nameFromUrl('https://mcp.example.com/x')).toBe('example')
    expect(nameFromUrl('http://localhost:3000/mcp')).toBe('localhost')
    expect(cleanName(' My Server__(beta) ')).toBe('My-Server_-beta')
  })
})

describe('form and entry', () => {
  const entries = [
    { type: 'http', url: 'https://a.example/mcp', headers: { 'X-B': '1', 'X-A': '2' }, enabled: true },
    { timeout: 30, url: ' https://a.example/mcp ', type: 'sse', headers: {} },
    { env: { B: '', A: 'x' }, args: ['', ' spaced ', '-y', '-y'], command: 'npx', disabled: false, autoApprove: [], nested: { deep: [1, null] } },
    { command: 'npx', args: [], env: {} }, { url: 'https://${HOST}/mcp' }, { url: 'https://a.example/${TEAM}/mcp' }, { command: 'node' }, { url: 'https://a.example' }
  ]
  it.each(entries.map(entry => [JSON.stringify(entry), entry]))('opening %s and saving it changes nothing', (text, entry) => {
    expect(formObstacle(entry)).toBe('')
    expect(JSON.stringify(fromForm(toForm(entry), entry))).toBe(text)
  })

  it('changes only what was changed', () => {
    const entry = entries[2]
    const form = toForm(entry)
    form.env[0].value = 'filled'
    form.env.push({ name: ' C ', value: 'y' }, { name: '', value: 'not yet named' })
    expect(fromForm(form, entry)).toEqual({ ...entry, env: { B: 'filled', A: 'x', C: 'y' } })
    form.args = '-y\n\n  @example/x  '
    expect(fromForm(form, entry).args).toEqual(['-y', '@example/x'])
    expect(entry.args).toHaveLength(4)
  })

  it('makes a clean entry from an empty form, and drops the other kind when the kind changes', () => {
    expect(fromForm({ ...toForm({ url: 'https://a.example' }), headers: [{ name: 'X-K', value: '1' }] })).toEqual({ type: 'http', url: 'https://a.example', headers: { 'X-K': '1' } })
    expect(fromForm(toForm({ command: 'npx', args: ['-y'] }))).toEqual({ command: 'npx', args: ['-y'] })
    const entry = { type: 'http', url: 'https://a.example', headers: { A: 'b' }, enabled: false }
    expect(fromForm({ ...toForm(entry), via: 'command', command: 'npx' }, entry)).toEqual({ enabled: false, command: 'npx' })
    expect(fromForm({ ...toForm({ command: 'npx' }), via: 'address', url: 'https://b.example' }, { command: 'npx', env: { A: 'b' } })).toEqual({ type: 'http', url: 'https://b.example' })
  })

  it('says when an entry does not fit a form', () => {
    for (const entry of [{ url: 'https://a', command: 'x' }, { command: 1 }, { command: 'x', args: [1] }, { command: 'x', args: ['a\nb'] }, { command: 'x', env: { A: 1 } }, { url: 'https://a', headers: [] }, []]) expect(formObstacle(entry)).not.toBe('')
    expect(otherFields(entries[2])).toEqual(['disabled', 'autoApprove', 'nested'])
  })
})

describe('what is still to be filled in', () => {
  it.each(['${API_KEY}', 'Bearer ${TOKEN}', '${input:key}', '<your-token>', 'YOUR_API_KEY', 'your-token-here', 'your token', 'xxxx', 'sk-xxxxxxxx', 'changeme', 'REPLACE_WITH_KEY', '/path/to/dir', 'sk-...', '{{token}}'])('marks %s', text => {
    expect(placeholderIn(text)).not.toBe('')
  })
  it.each(['', 'https://mcp.example.com/mcp', '-y', '@example/server', 'sk-a81bc81bdead4e5dabff90865d1e13b1', '/workspace/data', '--port=8080', 'a < b', 'yourself', 'true'])('leaves %s alone', text => {
    expect(placeholderIn(text)).toBe('')
  })
  it('names where they are, and what a value refers to', () => {
    expect(placeholders({ command: 'npx', args: ['-y', '/path/to/x'], env: { KEY: 'YOUR_KEY', EMPTY: '', OK: '1' } }).map(item => item.where)).toEqual(['Argument 2', 'KEY', 'EMPTY'])
    expect([referenceIn('Bearer ${A_1}'), referenceIn('${A}'), referenceIn('x${A}'), referenceIn('plain')]).toEqual(['A_1', 'A', '', ''])
  })
})

describe('what the strict agents leave out, against the runtimes themselves', () => {
  const left = [
    { command: 'npx', cwd: '/x' }, { command: 'npx', timeout: 5, weird: 1 }, { command: 'npx', disabled: 'no' }, { type: 'sse', url: 'https://a.example/sse' }, { type: 'stdio', url: 'https://a.example' },
    { url: 'https://a.example', headers: { Authorization: 'Bearer abc' } }, { url: 'https://a.example', headers: { authorization: '${TOKEN}' } }, { url: 'https://a.example', headers: { 'X Key': 'a' } },
    { url: 'https://a.example', headers: { 'X-Key': '' } }, { url: 'https://a.example', headers: { 'X-Key': 'a', 'x-key': 'b' } }, { url: 'https://user:pw@a.example/mcp' }, { url: '${DOCS_URL}/mcp' }, { url: 'https://a.example:${PORT}/mcp' },
    { command: 'npx', env: { 'A-B': 'x' } }, { command: 'npx', env: { A: '' } }
  ]
  const kept = [
    { command: 'npx', args: ['-y', '@example/x'], env: { A: 'b' } }, { type: 'http', url: 'https://a.example/mcp' }, { type: 'streamable-http', url: 'https://a.example/mcp', enabled: false },
    { url: 'https://a.example', headers: { Authorization: 'Bearer ${TOKEN}', 'X-Key': 'plain', 'X-Ref': '${KEY}' } }, { type: 'stdio', command: 'npx' }, { command: 'npx', args: [], env: {} },
    { command: 'npx', args: ['--h', 'a', '--h', 'b'], disabled: false, autoApprove: ['x'], alwaysAllow: [] }
  ]
  const servers = config => strict.map(([agent, convert]) => {
    const out = convert({ mcpServers: { it: config } })
    return `${agent} ${/"it"|\.it\]/.test(typeof out === 'string' ? out : JSON.stringify(out)) ? 'keeps' : 'leaves out'}`
  })

  it.each(left.map(config => [JSON.stringify(config), config]))('says so for %s', (_, config) => {
    expect(servers(config)).toEqual(['codex leaves out', 'cursor leaves out', 'openclaw leaves out'])
    expect(leftOutBecause(config)).not.toEqual([])
  })
  it.each(kept.map(config => [JSON.stringify(config), config]))('is silent about %s', (_, config) => {
    expect(servers(config)).toEqual(['codex keeps', 'cursor keeps', 'openclaw keeps'])
    expect(leftOutBecause(config)).toEqual([])
  })
  it('knows the servers no agent gets', () => {
    const { onlyServers } = require('../../../agent-runtime/common/mcp-entries.js')
    expect(asksForInput({ command: 'npx' }, '${input:name}')).toBe(true)
    for (const config of [{ command: 'npx', env: { '${input:key}': 'a' } }, { command: 'npx', env: { K: '${input:key}' } }, { command: 'npx', env: { K: '${KEY}' } }, { url: 'https://a.example', headers: { A: 'Bearer ${input:k}' }, disabled: true }])
      expect(asksForInput(config)).toBe(!('it' in onlyServers({ mcpServers: { it: config } }).mcpServers))
  })
})

it('looks for examples in a long hostile value without holding up the page', () => {
  const started = performance.now()
  for (const part of ['your ', 'your-', '{', '${', '<a ', '{{a']) placeholderIn(part.repeat(60000 / part.length))
  expect(performance.now() - started).toBeLessThan(1500)
  expect(placeholderIn('Bearer your personal access token')).toBe('your personal access token')
})
