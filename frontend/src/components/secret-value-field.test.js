// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import SecretValueField from './SecretValueField.vue'
import InlineSecret from './InlineSecret.vue'
import SecretsPane from './SecretsPane.vue'
import { MAX_SECRET_BYTES, secretValueBytes } from '../lib/secrets.js'

// #758: a secret delivered as a file is a whole key or config file. Its bytes must reach the
// session exactly as pasted or loaded — line endings and the final newline included.
const mocks = vi.hoisted(() => ({
  api: { listSecrets: vi.fn(), upsertSecret: vi.fn(), updateProject: vi.fn(), listSessions: vi.fn(),
    listProjects: vi.fn(), listSecretRequests: vi.fn() }
}))
vi.mock('../api.js', () => ({ api: mocks.api, config: {} }))

const PEM = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nBKcwggSjAgEAAoIBAQC7\n-----END PRIVATE KEY-----\n'
const CRLF = 'host = db.example.com\r\nuser = proof\r\n'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.api.listSecrets.mockResolvedValue([])
  mocks.api.listSessions.mockResolvedValue([])
  mocks.api.listProjects.mockResolvedValue([])
  mocks.api.listSecretRequests.mockResolvedValue([])
  mocks.api.upsertSecret.mockResolvedValue({ id: 'n1', name: 'key.pem', delivery: 'file' })
})

function mountField(props = {}) {
  const wrapper = mount(SecretValueField, {
    props: { id: 'v', delivery: 'file', modelValue: '', 'onUpdate:modelValue': v => wrapper.setProps({ modelValue: v }), ...props }
  })
  return wrapper
}

function paste(target, text, { start = 0, end = start } = {}) {
  target.element.setSelectionRange(start, end)
  const event = new Event('paste', { bubbles: true, cancelable: true })
  event.clipboardData = { getData: type => (type === 'text/plain' ? text : '') }
  target.element.dispatchEvent(event)
  return event
}

function choose(wrapper, file) {
  const input = wrapper.get('[data-secret-value-file]')
  Object.defineProperty(input.element, 'files', { value: [file], configurable: true })
  return input.trigger('change')
}

describe('SecretValueField', () => {
  it('stays a one-line password input for an environment variable', () => {
    const wrapper = mountField({ delivery: 'env' })
    expect(wrapper.find('textarea').exists()).toBe(false)
    expect(wrapper.get('input').attributes('type')).toBe('password')
    expect(wrapper.find('[data-secret-value-load]').exists()).toBe(false)
  })

  it('is a masked monospace textarea for a file, with show and hide', async () => {
    const wrapper = mountField({ modelValue: PEM })
    const area = wrapper.get('textarea')
    expect(area.classes()).toContain('masked')
    expect(area.attributes('spellcheck')).toBe('false')
    expect(area.attributes('wrap')).toBe('off')
    const toggle = wrapper.get('[data-secret-value-toggle]')
    expect(toggle.text()).toBe('Show')
    expect(toggle.attributes('aria-pressed')).toBe('false')
    await toggle.trigger('click')
    expect(wrapper.get('textarea').classes()).not.toContain('masked')
    expect(toggle.text()).toBe('Hide')
    expect(toggle.attributes('aria-pressed')).toBe('true')
  })

  it('keeps a pasted file exactly, CRLF and trailing newline included', async () => {
    const wrapper = mountField()
    const event = paste(wrapper.get('textarea'), CRLF)
    await flushPromises()
    expect(event.defaultPrevented).toBe(true)
    expect(wrapper.props('modelValue')).toBe(CRLF)
  })

  it('inserts a paste at the caret, counting each CRLF as the one character the textarea shows', async () => {
    const wrapper = mountField({ modelValue: 'a\r\nb\r\nc' })
    // The display is "a\nb\nc": offset 4 is just before "c".
    paste(wrapper.get('textarea'), 'X\r\n', { start: 4 })
    await flushPromises()
    expect(wrapper.props('modelValue')).toBe('a\r\nb\r\nX\r\nc')
  })

  it('counts UTF-8 bytes and lines, and flags a value over the limit', async () => {
    const wrapper = mountField({ modelValue: PEM })
    expect(wrapper.get('[data-secret-value-size]').text()).toBe(`${secretValueBytes(PEM)} B of 16.0 KiB · 4 lines`)
    await wrapper.setProps({ modelValue: 'ä'.repeat(MAX_SECRET_BYTES / 2 + 1) })
    expect(wrapper.get('[data-secret-value-size]').classes()).toContain('over')
    expect(wrapper.get('[data-secret-value-error]').text()).toContain('Too large')
  })

  it('refuses to copy the value out while it is masked', () => {
    const wrapper = mountField({ modelValue: PEM })
    const event = new Event('copy', { bubbles: true, cancelable: true })
    wrapper.get('textarea').element.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
  })

  it('loads a local file byte for byte, a byte order mark included', async () => {
    const wrapper = mountField()
    const content = '﻿' + CRLF
    await choose(wrapper, new File([content], 'db.conf'))
    await flushPromises()
    expect(wrapper.props('modelValue')).toBe(content)
    expect(wrapper.find('[data-secret-value-error]').exists()).toBe(false)
  })

  it('refuses a file that is not UTF-8 text, too large, or holds a NUL', async () => {
    const wrapper = mountField()
    await choose(wrapper, new File([new Uint8Array([0xff, 0xfe, 0x00, 0x80])], 'key.der'))
    await flushPromises()
    expect(wrapper.get('[data-secret-value-error]').text()).toContain('not UTF-8 text')
    await choose(wrapper, new File(['x'.repeat(MAX_SECRET_BYTES + 1)], 'big.txt'))
    await flushPromises()
    expect(wrapper.get('[data-secret-value-error]').text()).toContain('limited to 16.0 KiB')
    await choose(wrapper, new File(['a\0b'], 'nul.txt'))
    await flushPromises()
    expect(wrapper.get('[data-secret-value-error]').text()).toContain('NUL')
    expect(wrapper.props('modelValue')).toBe('')
  })
})

describe('the secret forms send a file value unchanged', () => {
  it('+ New secret in the session dialogs', async () => {
    const wrapper = mount(InlineSecret, { props: { chosen: [], open: true } })
    await wrapper.get('input').setValue('key.pem')
    await wrapper.get('select').setValue('file')
    const value = wrapper.get('textarea')
    expect(value.classes()).toContain('masked')
    paste(value, PEM)
    await flushPromises()
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(mocks.api.upsertSecret).toHaveBeenCalledWith({ name: 'key.pem', delivery: 'file', value: PEM })
  })

  it('+ New secret refuses a value over the limit before sending it', async () => {
    const wrapper = mount(InlineSecret, { props: { chosen: [], open: true } })
    await wrapper.get('input').setValue('key.pem')
    await wrapper.get('select').setValue('file')
    await wrapper.get('textarea').setValue('x'.repeat(MAX_SECRET_BYTES + 1))
    expect(wrapper.get('.primary').element.disabled).toBe(true)
    await wrapper.get('form').trigger('submit')
    expect(mocks.api.upsertSecret).not.toHaveBeenCalled()
  })

  it('Settings → Secrets', async () => {
    const wrapper = mount(SecretsPane)
    await flushPromises()
    await wrapper.get('[data-secret-add]').trigger('click')
    await wrapper.get('[data-secret-name]').setValue('db.conf')
    await wrapper.get('[data-secret-delivery]').setValue('file')
    const value = wrapper.get('[data-secret-value]')
    expect(value.element.tagName).toBe('TEXTAREA')
    paste(value, CRLF)
    await flushPromises()
    await wrapper.get('[data-secret-save]').trigger('click')
    await flushPromises()
    expect(mocks.api.upsertSecret).toHaveBeenCalledWith({ name: 'db.conf', delivery: 'file', value: CRLF, description: null })
    expect(wrapper.html()).not.toContain('db.example.com')
  })
})

describe('a secret for the browser (#958)', () => {
  it('says that a short value cannot be hidden, and saves it all the same', async () => {
    const wrapper = mount(InlineSecret, { attachTo: document.body, props: { open: true, chosen: [] } })
    const [name, value] = [wrapper.get('input[maxlength]'), () => wrapper.get('input[type=password]')]
    await name.setValue('door-pin')
    await value().setValue('4711')
    expect(wrapper.find('[data-secret-value-short]').exists()).toBe(false)
    await wrapper.get('select').setValue('browser')
    expect(wrapper.get('[data-secret-value-short]').text()).toBe("Short values (under 8 characters) can't be hidden if a page shows them as text.")
    expect(wrapper.get('button.primary').attributes('disabled')).toBeDefined()
    await wrapper.get('[data-secret-sites]').setValue('https://signin.example\n')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(mocks.api.upsertSecret).toHaveBeenCalledWith({ name: 'door-pin', delivery: 'browser', value: '4711', sites: ['https://signin.example'], anyField: false })
    wrapper.unmount()
  })
  it('has no note for a longer value', async () => {
    const wrapper = mountField({ delivery: 'browser' })
    await wrapper.get('input').setValue('12345678')
    expect(wrapper.find('[data-secret-value-short]').exists()).toBe(false)
  })
})
