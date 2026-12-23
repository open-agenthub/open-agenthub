// @vitest-environment happy-dom
// Regression guard for #748: everything an agent or user writes ends up in renderMarkdown, whose
// result is bound with v-html in the transcript, the streaming Workspace and the Files preview. The
// renderer escapes first and builds a fixed set of tags, so instead of listing what must not appear
// this pins the complete set of elements and attributes that can — a new transform that lets one
// more through fails here before it reaches a v-html.
import { describe, expect, it } from 'vitest'
import { renderMarkdown } from './markdown.js'
import { XSS_PAYLOADS } from './render-safety.fixtures.js'

const ELEMENTS = new Set(['P', 'BR', 'A', 'STRONG', 'EM', 'DEL', 'CODE', 'PRE', 'H3', 'H4', 'H5', 'UL', 'OL', 'LI',
  'INPUT', 'BLOCKQUOTE', 'HR', 'DIV', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD'])
const ALIGN_STYLES = new Set(['text-align:center', 'text-align:right'])

function violations(html) {
  const template = document.createElement('template')
  template.innerHTML = html
  const found = []
  for (const el of template.content.querySelectorAll('*')) {
    if (!ELEMENTS.has(el.tagName)) found.push(`element <${el.tagName.toLowerCase()}>`)
    for (const { name, value } of el.attributes) {
      if (name === 'href' && el.tagName === 'A' && /^https?:\/\//.test(value)) continue
      if (name === 'target' && value === '_blank') continue
      if (name === 'rel' && value === 'noopener noreferrer') continue
      if (name === 'class' && /^(md-code|md-code md-mermaid|md-table|task)$/.test(value)) continue
      if (name === 'style' && ALIGN_STYLES.has(value)) continue
      if (el.tagName === 'INPUT' && ((name === 'type' && value === 'checkbox') || name === 'disabled' || name === 'checked')) continue
      found.push(`${el.tagName.toLowerCase()}[${name}="${value}"]`)
    }
  }
  return found
}

// Every markdown construct with its own transform, so a payload is tried inside each of them.
const WRAPPERS = [
  ['plain', p => p],
  ['link text', p => `[${p}](https://example.com)`],
  ['bold', p => `**${p}**`],
  ['emphasis', p => `x *${p}* y`],
  ['strike', p => `~~${p}~~`],
  ['code span', p => '`' + p + '`'],
  ['heading', p => `## ${p}`],
  ['list', p => `- ${p}`],
  ['task', p => `- [x] ${p}`],
  ['quote', p => `> ${p}`],
  ['table', p => `| ${p} | b |\n|:--:|--:|\n| ${p} | c |`],
  ['fence', p => '```\n' + p + '\n```'],
  ['mermaid fence', p => '```mermaid\n' + p + '\n```']
]

describe('renderMarkdown with hostile input (#748)', () => {
  for (const [id, payload] of XSS_PAYLOADS) {
    it(`emits only its own tags for ${id}`, () => {
      for (const [where, wrap] of WRAPPERS) {
        expect({ where, found: violations(renderMarkdown(wrap(payload))) }).toEqual({ where, found: [] })
      }
    })
  }

  it('emits only its own tags for all payloads in one message', () => {
    expect(violations(renderMarkdown(XSS_PAYLOADS.map(([, p]) => p).join('\n\n')))).toEqual([])
  })

  it('keeps an http(s) link and drops every other scheme', () => {
    const template = document.createElement('template')
    template.innerHTML = renderMarkdown([
      '[ok](https://example.com/a?b=1&c=2)',
      '[js](javascript:alert(1))', '[data](data:text/html,x)', '[file](file:///etc/passwd)', '[rel](//example.com)'
    ].join('\n\n'))
    expect([...template.content.querySelectorAll('a')].map(a => a.getAttribute('href'))).toEqual(['https://example.com/a?b=1&c=2'])
  })

  it('cannot close the href attribute from the url', () => {
    const template = document.createElement('template')
    template.innerHTML = renderMarkdown('[x](https://example.com/"onmouseover="alert(1))')
    const [link] = template.content.querySelectorAll('a')
    expect(link.getAttributeNames().sort()).toEqual(['href', 'rel', 'target'])
    expect(link.getAttribute('href')).toBe('https://example.com/"onmouseover="alert(1')
  })
})
