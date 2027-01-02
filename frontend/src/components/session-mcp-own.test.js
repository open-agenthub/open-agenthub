// @vitest-environment happy-dom
import { afterEach, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { h, ref } from 'vue'
import McpSection from './McpSection.vue'

const stored = '{"inputs":[],  "mcpServers":{"docs":{"url":"https://docs.example.com/mcp","x-own":{"n":null}},"issues":{"command":"npx","env":{"K":"v"}}}}'
let wrapper, json, section
afterEach(() => wrapper.unmount())
async function open(text = '') {
  json = ref(text); section = ref(null)
  wrapper = mount({ render: () => h(McpSection, { ref: section, json: json.value, 'onUpdate:json': value => { json.value = value } }) }, { attachTo: document.body })
  await flushPromises()
}
const click = async (selector, index = 0) => { await wrapper.findAll(selector)[index].trigger('click'); await flushPromises() }
async function paste(text) {
  const box = wrapper.get('[data-mcp-paste]')
  box.element.value = text
  box.element.dispatchEvent(new InputEvent('input', { inputType: 'insertFromPaste', bubbles: true }))
  await flushPromises()
}
const at = selector => expect(document.activeElement).toBe(wrapper.get(selector).element)

it('is one button until a server is added, and stays empty until something is entered', async () => {
  await open()
  expect(wrapper.find('[data-mcp-editor]').exists()).toBe(false)
  await click('[data-mcp-add-own]')
  at('[data-mcp-paste]')
  expect([json.value, section.value.check()]).toEqual(['', true])
  await wrapper.get('[data-mcp-name]').setValue('docs')
  await wrapper.get('[data-mcp-url]').setValue('https://a.example/mcp')
  expect(JSON.parse(json.value)).toEqual({ mcpServers: { docs: { type: 'http', url: 'https://a.example/mcp' } } })
})

it('leaves a stored text alone when it is only looked at', async () => {
  await open(stored)
  expect(wrapper.findAll('[data-mcp-found] li')).toHaveLength(2)
  expect(wrapper.get('[data-mcp-beside]').text()).toContain('inputs')
  await click('[data-mcp-found-open]', 1)
  await click('[data-mcp-as-text]')
  expect(wrapper.get('[data-mcp-config]').element.value).toBe(stored)
  await click('[data-mcp-as-form]')
  expect(json.value).toBe(stored)
})

it('adds what is pasted to the servers that are there', async () => {
  await open(stored)
  await paste('{"mcpServers":{"more":{"command":"node"}}}')
  const wanted = JSON.parse(stored); wanted.mcpServers.more = { command: 'node' }
  expect(JSON.parse(json.value)).toEqual(wanted)
  expect(wrapper.get('[data-mcp-which]').text()).toBe('more, 3 of 3')
})

it('removes one server, and the last one', async () => {
  await open(stored)
  await click('[data-mcp-remove]', 0)
  expect(Object.keys(JSON.parse(json.value).mcpServers)).toEqual(['issues'])
  await click('[data-mcp-remove]', 0)
  expect(JSON.parse(json.value)).toEqual({ inputs: [], mcpServers: {} })
  expect(section.value.check()).toBe(true)
})

it('does not let two servers share a name, because one would vanish', async () => {
  await open(stored)
  await paste('{"mcpServers":{"docs":{"command":"node"}}}')
  expect(section.value.check()).toBe(false)
  await flushPromises()
  at('[data-mcp-name]')
  expect(wrapper.get('[data-mcp-name-problem]').text()).toContain('Another server of this session')
  await wrapper.get('[data-mcp-name]').setValue('docs-2')
  expect(section.value.check()).toBe(true)
  expect(Object.keys(JSON.parse(json.value).mcpServers)).toEqual(['docs', 'issues', 'docs-2'])
})

it('goes to the mistake, and does not let it out as JSON either', async () => {
  await open(stored)
  await wrapper.get('[data-mcp-url]').setValue('')
  await click('[data-mcp-found-open]', 1)
  await click('[data-mcp-as-text]')
  at('[data-mcp-url]')
  expect(wrapper.find('#mcp-json').exists()).toBe(false)
})

it('keeps a text the form cannot hold, and says so', async () => {
  await open('{"mcpServers":{"a":null}}')
  expect(wrapper.get('#mcp-json').element.value).toBe('{"mcpServers":{"a":null}}')
  await click('[data-mcp-as-form]')
  expect(wrapper.get('[data-mcp-text-problem]').text()).toContain('cannot show this')
  expect(json.value).toBe('{"mcpServers":{"a":null}}')
})

it('takes over a text from outside', async () => {
  await open(stored)
  json.value = ''
  await flushPromises()
  expect(wrapper.find('[data-mcp-editor]').exists()).toBe(false)
  json.value = stored
  await flushPromises()
  expect(wrapper.findAll('[data-mcp-found] li')).toHaveLength(2)
})

// Each of these could be saved before there was a form, and nobody touched it.
const ODD = { address: { url: '${DOCS_URL}/mcp' }, host: { type: 'http', url: 'https://${HOST}/mcp' }, neither: { 'x-own': 1 }, empty: {}, ['n'.repeat(70)]: { command: 'x' }, headers: { url: 'https://a.example', headers: { '': 'v' } } }
it.each(Object.keys(ODD))('does not hold up a save for a stored server nobody touched: %s', async name => {
  const text = JSON.stringify({ mcpServers: { fine: { command: 'x' }, [name]: ODD[name] } })
  await open(text)
  expect(section.value.check()).toBe(true)
  await click('[data-mcp-found-open]', 1)
  expect(section.value.check()).toBe(true)
  expect(json.value).toBe(text)
  // Another server is new and wrong: that one is named, not the stored one.
  await click('[data-mcp-add-own]')
  await wrapper.get('[data-mcp-name]').setValue('new')
  expect(section.value.check()).toBe(false)
  await flushPromises()
  at('[data-mcp-url]')
  expect(wrapper.get('[data-mcp-name]').element.value).toBe('new')
})

it('names the changed one of two servers with one name, wherever it stands', async () => {
  await open(stored)
  await wrapper.get('[data-mcp-name]').setValue('issues')
  await click('[data-mcp-found-open]', 1)
  expect(section.value.check()).toBe(false)
  await flushPromises()
  expect(wrapper.get('[data-mcp-which]').text()).toBe('issues, 1 of 2')
})
