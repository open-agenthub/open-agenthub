// @vitest-environment happy-dom
// #748: what an agent writes reaches the conversation (every transcript role, tool names and
// output, fleet messages, notes) and the Files preview. Mounting the real components with standard
// sanitiser inputs checks the whole path — v-html sites and text interpolation alike — for markup
// that could run: an element that loads or executes, an event-handler attribute, or a link that is
// not http(s). The Chromium run in tests/RenderSafetyProof confirms the same against a real engine.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { XSS_PAYLOADS, FILE_PAYLOADS } from '../lib/render-safety.fixtures.js'

vi.mock('../lib/mermaid.js', () => ({ renderMermaidBlocks: vi.fn() }))
const mocks = vi.hoisted(() => ({ content: vi.fn() }))
vi.mock('../api.js', () => ({
  api: { issueSessionFileStream: vi.fn() },
  getSessionFileContent: mocks.content,
  getSharedSessionFileContent: mocks.content,
  sharedSessionFileContentUrl: () => '/api/shared/x'
}))

import ConversationTimeline from './workspace/ConversationTimeline.vue'
import FilePreview from './FilePreview.vue'
import { toTranscriptItems } from '../lib/transcript.js'

const ACTIVE = 'script, iframe, object, embed, img, image, foreignObject, style, link, meta, base, form, math, noscript, details[ontoggle]'

function executable(root) {
  const found = [...root.querySelectorAll(ACTIVE)].map(el => `<${el.tagName.toLowerCase()}>`)
  for (const el of root.querySelectorAll('*')) {
    for (const name of el.getAttributeNames()) {
      if (name.startsWith('on')) found.push(`${el.tagName.toLowerCase()}[${name}]`)
      if (['href', 'src', 'action', 'formaction', 'xlink:href', 'data'].includes(name) &&
        !/^(https?:\/\/|blob:|data:image\/svg\+xml;base64,)/.test(el.getAttribute(name))) found.push(`${el.tagName.toLowerCase()}[${name}]`)
    }
  }
  return found
}

const ALL = XSS_PAYLOADS.map(([, p]) => p).join('\n\n')

describe('conversation with hostile content (#748)', () => {
  it('renders every role without anything executable', () => {
    const items = toTranscriptItems({ source: 'native', entries: [
      { role: 'user', text: ALL },
      { role: 'assistant', text: ALL },
      { role: 'tool', tool: XSS_PAYLOADS[1][1], text: ALL },
      { role: 'result', text: ALL },
      { role: 'note', text: ALL, at: '2026-12-23T08:00:00Z' },
      { role: 'boundary', text: ALL },
      // A fleet message: the sender's name and the body both come from another agent.
      { role: 'user', text: `[AgentHub fleet message from "${XSS_PAYLOADS[0][1]}" (id abc)]\n${ALL}` },
      { role: XSS_PAYLOADS[2][1], text: ALL }
    ] })
    const wrapper = mount(ConversationTimeline, { props: {
      items,
      pending: [{ key: 'p', kind: 'sent', label: XSS_PAYLOADS[1][1], state: 'waiting', text: ALL }],
      decided: [{ key: 'd', decision: 'allow', text: ALL }]
    }, attachTo: document.body })
    try {
      expect(wrapper.findAll('[data-workspace-role]').length).toBeGreaterThan(2)
      expect(executable(wrapper.element)).toEqual([])
      expect(globalThis.__xss).toBeUndefined()
    } finally { wrapper.unmount() }
  })
})

describe('Files preview with hostile content (#748)', () => {
  beforeEach(() => {
    URL.createObjectURL = vi.fn(blob => `blob:${blob.type}`)
    URL.revokeObjectURL = vi.fn()
  })

  for (const [id, mimeType, body] of FILE_PAYLOADS) {
    it(`previews ${id} (${mimeType}) without anything executable on the page`, async () => {
      mocks.content.mockResolvedValue(new Blob([body], { type: mimeType }))
      const wrapper = mount(FilePreview, { props: {
        sessionId: 's1', file: { id: 'f1', name: `${id}<img src=x onerror=alert(1)>`, mimeType, size: body.length, state: 'Ready' }, capabilities: {}
      }, attachTo: document.body })
      try {
        await flushPromises()
        // FileReader (the SVG path) settles outside the promise queue flushPromises drains.
        await vi.waitFor(() => expect(wrapper.find('[data-file-preview]').exists()).toBe(true))
        // The preview's own <img>/<iframe> is the one allowed loader; what it points at is checked below.
        const frame = wrapper.find('[data-file-preview="image"], [data-file-preview="pdf"]')
        const rest = wrapper.element.cloneNode(true)
        rest.querySelector('[data-file-preview="image"], [data-file-preview="pdf"]')?.remove()
        expect(executable(rest)).toEqual([])
        if (mimeType === 'image/svg+xml') {
          // An SVG must never become a same-origin blob: document; an <img> does not run its scripts.
          expect(frame.element.tagName).toBe('IMG')
          expect(frame.attributes('src')).toMatch(/^data:image\/svg\+xml;base64,/)
        } else if (mimeType === 'application/pdf') {
          expect(frame.attributes('src')).toBe('blob:application/pdf')
        } else if (mimeType === 'image/png') {
          expect(frame.element.tagName).toBe('IMG')
        } else {
          expect(frame.exists()).toBe(false)
        }
        expect(globalThis.__xss).toBeUndefined()
      } finally { wrapper.unmount() }
    })
  }
})
