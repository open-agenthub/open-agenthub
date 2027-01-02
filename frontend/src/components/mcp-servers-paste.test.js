// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import McpServersPane from './McpServersPane.vue'

const api = vi.hoisted(() => ({ mcpServers: vi.fn(), createMcpServer: vi.fn(), createMcpServerFromApi: vi.fn(), updateMcpServer: vi.fn() }))
vi.mock('../api.js', () => ({ api }))
let wrapper
beforeEach(() => { vi.clearAllMocks(); api.mcpServers.mockResolvedValue([]); api.createMcpServer.mockResolvedValue({}) })
afterEach(() => wrapper.unmount())

const many = JSON.stringify({ inputs: [], mcpServers: {
  issues: { command: 'npx', args: ['-y', '@example/issues'], env: { TOKEN: 'YOUR_KEY' } },
  docs: { type: 'http', url: 'https://docs.example.com/mcp', headers: { Authorization: 'Bearer ${DOCS_TOKEN}' } },
  notes: { command: 'notes', env: { KEY: '${input:key}' } } } })
async function open() {
  wrapper = mount(McpServersPane, { attachTo: document.body })
  await flushPromises()
  await wrapper.get('[data-mcp-add]').trigger('click')
}
async function paste(text) {
  // As a browser does it: first the event, then the text, then "input".
  const box = wrapper.get('[data-mcp-paste]')
  await box.trigger('paste')
  box.element.value = text
  box.element.dispatchEvent(new InputEvent('input', { inputType: 'insertFromPaste', bubbles: true }))
  await flushPromises()
}
const submit = async () => { await wrapper.get('[data-mcp-form]').trigger('submit'); await flushPromises() }
const saved = () => api.createMcpServer.mock.calls.map(([payload]) => payload.name)

it('fills the form from a README, saves nothing and goes to the name', async () => {
  await open()
  await paste('Add this:\n```json\n' + JSON.stringify({ mcpServers: { issues: JSON.parse(many).mcpServers.issues } }) + '\n```')
  expect(wrapper.get('[data-mcp-name]').element.value).toBe('issues')
  expect(wrapper.get('[data-mcp-command]').element.value).toBe('npx')
  expect(wrapper.get('[data-mcp-to-fill]').text()).toContain('YOUR_KEY')
  expect(wrapper.get('[data-mcp-paste-read]').text()).toContain('the pasted text was not stored')
  expect(document.activeElement).toBe(wrapper.get('[data-mcp-name]').element)
  expect(api.createMcpServer).not.toHaveBeenCalled()
})

it('lists several servers, names what is not used, and saves the ticked ones', async () => {
  await open()
  await paste(many)
  expect(wrapper.get('[data-mcp-paste-read]').text()).toContain('Not used: inputs.')
  const rows = wrapper.findAll('[data-mcp-found] li')
  expect(rows.map(row => /to fill in/.test(row.text()))).toEqual([true, false, true])
  expect(wrapper.get('[data-mcp-which]').text()).toBe('issues, 1 of 3')
  await wrapper.findAll('[data-mcp-found-open]')[2].trigger('click')
  expect(wrapper.get('[data-mcp-which]').text()).toBe('notes, 3 of 3')
  expect(wrapper.get('[data-mcp-asks]').text()).toContain('No agent gets this server')
  await wrapper.findAll('[data-mcp-found-include]')[2].setValue(false)
  expect(wrapper.get('[data-mcp-save]').text()).toBe('Save 2 servers')
  await submit()
  expect(saved()).toEqual(['issues', 'docs'])
  expect(wrapper.find('[data-mcp-form]').exists()).toBe(false)
})

it('does not save a server twice when a later one was refused', async () => {
  await open()
  await paste(many)
  api.createMcpServer.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('refused'))
  await submit()
  expect(wrapper.get('[data-mcp-form-error]').text()).toBe('refused')
  expect(wrapper.get('[data-mcp-name]').element.value).toBe('docs')
  await submit()
  expect(saved()).toEqual(['issues', 'docs', 'docs', 'notes'])
})

it('opens the first server with a mistake, and saves none before it is corrected', async () => {
  await open()
  await paste(many)
  await wrapper.findAll('[data-mcp-found-open]')[1].trigger('click')
  await wrapper.get('[data-mcp-url]').setValue('')
  await wrapper.findAll('[data-mcp-found-open]')[0].trigger('click')
  await submit()
  expect(api.createMcpServer).not.toHaveBeenCalled()
  expect(document.activeElement).toBe(wrapper.get('[data-mcp-url]').element)
  expect(wrapper.get('[data-mcp-error=url]').text()).toBe('Address is required.')
})

it('asks before a paste replaces what was entered', async () => {
  await open()
  await wrapper.get('[data-mcp-name]').setValue('mine')
  await paste(many)
  expect(wrapper.get('[data-mcp-name]').element.value).toBe('mine')
  await wrapper.get('[data-mcp-paste-replace]').trigger('click')
  await flushPromises()
  expect(wrapper.get('[data-mcp-name]').element.value).toBe('issues')
})

it('says why a paste cannot be read and keeps it', async () => {
  await open()
  await paste('{ "mcpServers": ')
  expect(wrapper.get('[data-mcp-paste-error]').text()).not.toBe('')
  expect(wrapper.get('[data-mcp-paste]').element.value).toBe('{ "mcpServers": ')
})

it('saves an edited entry with its unknown fields', async () => {
  const configJson = '{"type":"http","url":"https://a.example/mcp","x-own":{"a":1}}'
  api.mcpServers.mockResolvedValue([{ id: 'm', name: 'a', kind: 'raw', mine: true, configJson }])
  wrapper = mount(McpServersPane, { attachTo: document.body })
  await flushPromises()
  await wrapper.get('[data-mcp-edit]').trigger('click')
  await submit()
  expect(api.updateMcpServer.mock.calls[0][1].configJson).toBe(configJson)
  await wrapper.get('[data-mcp-edit]').trigger('click')
  await wrapper.get('[data-mcp-url]').setValue('https://b.example/mcp')
  await submit()
  expect(JSON.parse(api.updateMcpServer.mock.calls[1][1].configJson)).toEqual({ type: 'http', url: 'https://b.example/mcp', 'x-own': { a: 1 } })
})

it('never leaves the keyboard without a place when a button goes away', async () => {
  await open()
  const at = selector => expect(document.activeElement).toBe(wrapper.get(selector).element)
  await wrapper.get('[data-mcp-name]').setValue('mine')
  await paste(JSON.stringify({ url: 'https://a.example/mcp', headers: { Authorization: 'Bearer abc' }, weird: 1 }))
  await wrapper.get('[data-mcp-paste-keep]').trigger('click'); await flushPromises()
  at('[data-mcp-paste]')
  await wrapper.get('[data-mcp-paste-read-button]').trigger('click'); await flushPromises()
  await wrapper.get('[data-mcp-paste-replace]').trigger('click'); await flushPromises()
  at('[data-mcp-name]')
  await wrapper.get('[data-mcp-drop-fields]').trigger('click'); await flushPromises()
  at('[data-mcp-url]')
  await wrapper.get('[data-mcp-use-secret]').trigger('click'); await flushPromises()
  at('[data-mcp-secret-undo]')
  expect(wrapper.get('[data-mcp-value]').element.value).toMatch(/^Bearer \$\{MCP_.*TOKEN\}$/)
  await wrapper.get('[data-mcp-secret-undo]').trigger('click'); await flushPromises()
  at('[data-mcp-value]')
  expect(wrapper.get('[data-mcp-value]').element.value).toBe('Bearer abc')
  await wrapper.get('[data-mcp-name]').setValue('a')
  await submit()
  at('[data-mcp-add]')
})

it('leads from what is still to fill in to its field, in the form and as JSON', async () => {
  await open()
  await paste(JSON.stringify({ command: 'npx', args: ['<name>'], env: { A: 'ok', TOKEN: 'YOUR_KEY' } }))
  const go = async index => { await wrapper.findAll('[data-mcp-go]')[index].trigger('click'); await flushPromises() }
  await go(0); expect(document.activeElement).toBe(wrapper.get('[data-mcp-args]').element)
  await go(1); expect(document.activeElement).toBe(wrapper.findAll('[data-mcp-value]')[1].element)
  await wrapper.get('[data-mcp-tab=json]').trigger('click')
  await go(1); expect(document.activeElement).toBe(wrapper.get('[data-mcp-config]').element)
})

it('points to a session secret for a typed header value only', async () => {
  await open()
  await paste('{"url":"https://a.example/mcp","headers":{"X-Key":"abc"}}')
  expect(wrapper.get('[data-mcp-better]').text()).toContain('delivered as the variable NAME')
  await wrapper.get('[data-mcp-value]').setValue('${KEY}')
  expect(wrapper.find('[data-mcp-better]').exists()).toBe(false)
})

it('says in the list what a saved server still needs', async () => {
  const item = (id, config) => ({ id, name: id, kind: 'raw', mine: true, configJson: config && JSON.stringify(config) })
  api.mcpServers.mockResolvedValue([item('open', { command: 'x', env: { K: 'YOUR_KEY' } }), item('secret', { url: 'https://a.example', headers: { Authorization: 'Bearer ${T}' } }), item('foreign', null)])
  wrapper = mount(McpServersPane, { attachTo: document.body })
  await flushPromises()
  expect(wrapper.findAll('[data-mcp-row]').map(row => row.find('[data-mcp-row-open]').exists())).toEqual([true, false, false])
})

it('hides the values again when another server takes the place of the one shown', async () => {
  const item = id => ({ id, name: id, kind: 'raw', mine: true, configJson: JSON.stringify({ command: id, env: { TOKEN: `secret-of-${id}` } }) })
  api.mcpServers.mockResolvedValue([item('a'), item('b')])
  wrapper = mount(McpServersPane, { attachTo: document.body })
  await flushPromises()
  const type = () => wrapper.get('[data-mcp-value]').element.type
  await wrapper.findAll('[data-mcp-edit]')[0].trigger('click')
  expect(type()).toBe('password')
  await wrapper.get('[data-mcp-show-values]').trigger('click')
  expect(type()).toBe('text')
  await wrapper.findAll('[data-mcp-edit]')[1].trigger('click')
  expect(wrapper.get('[data-mcp-value]').element.value).toBe('secret-of-b')
  expect(type()).toBe('password')
})

it('changes the description of a saved server the form would not accept as new', async () => {
  const configJson = '{"x-own":1}'
  api.mcpServers.mockResolvedValue([{ id: 'm', name: 'a', kind: 'raw', mine: true, configJson }])
  wrapper = mount(McpServersPane, { attachTo: document.body })
  await flushPromises()
  await wrapper.get('[data-mcp-edit]').trigger('click')
  await wrapper.get('[data-mcp-desc]').setValue('Old one')
  await submit()
  expect(api.updateMcpServer).toHaveBeenCalledWith('m', expect.objectContaining({ description: 'Old one', configJson }))
})
