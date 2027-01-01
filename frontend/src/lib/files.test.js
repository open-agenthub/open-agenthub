import { afterEach, describe, expect, it, vi } from 'vitest'
import { hasTime, newestFirst, previewKind, savedExact, savedShort } from './files.js'

const ready = (mimeType, extra = {}) => ({ id: 'f1', name: 'file', mimeType, state: 'Ready', ...extra })

describe('file preview routing', () => {
  it.each([
    ['image/png', 'image'],
    ['application/pdf', 'pdf'],
    ['text/markdown', 'markdown'],
    ['text/plain', 'text'],
    ['video/mp4', 'video'],
    ['video/webm', 'video'],
    ['video/quicktime', 'download'],
    ['text/html', 'download'],
    ['image/svg+xml', 'image']
  ])('routes %s to %s', (mimeType, expected) => {
    expect(previewKind(ready(mimeType), {})).toBe(expected)
  })

  it('honors the inline types advertised by the capabilities endpoint', () => {
    expect(previewKind(ready('image/png'), { directPreviewMimeTypes: ['application/pdf'] }))
      .toBe('download')
  })

  it('routes office conversions and lifecycle states explicitly', () => {
    const docx = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    expect(previewKind(ready(docx, { previewState: 'Ready', previewFileId: 'pdf-1' }), {})).toBe('office-pdf')
    expect(previewKind(ready(docx, { previewState: 'Converting' }), {})).toBe('pending')
    expect(previewKind({ ...ready('image/png'), state: 'Expired' }, {})).toBe('expired')
    expect(previewKind({ ...ready('image/png'), state: 'Uploading' }, {})).toBe('pending')
  })
})

describe('when a file was saved', () => {
  afterEach(() => vi.unstubAllEnvs())
  const now = new Date(2027, 0, 1, 15, 0)
  const clock = date => date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })

  it('shows the time today, day and time for half a year, then the date with its year', () => {
    const today = new Date(2027, 0, 1, 0, 5), lastYear = new Date(2026, 11, 31, 23, 55), old = new Date(2026, 5, 1, 9, 0)
    expect(savedShort(today.toISOString(), now)).toBe(clock(today))
    expect(savedShort(lastYear.toISOString(), now)).toContain(clock(lastYear))
    expect(savedShort(lastYear.toISOString(), now)).toContain('31')
    expect(savedShort(lastYear.toISOString(), now)).not.toContain('2026')
    expect(savedShort(old.toISOString(), now)).toContain('2026')
    expect(savedShort(old.toISOString(), now)).not.toContain(clock(old))
  })

  it('uses the time zone of the viewer', () => {
    vi.stubEnv('TZ', 'Pacific/Auckland')
    const there = savedExact('2027-01-01T12:30:05Z')
    vi.stubEnv('TZ', 'America/Los_Angeles')
    expect(savedExact('2027-01-01T12:30:05Z')).not.toBe(there)
  })

  it('tells two files of one minute apart, and puts the newest first', () => {
    const files = [{ id: 'a', savedAt: '2027-01-01T12:30:05Z' }, { id: 'old hub' }, { id: 'b', savedAt: '2027-01-01T12:30:41Z' }]
    expect(savedExact(files[0].savedAt)).not.toBe(savedExact(files[2].savedAt))
    expect(newestFirst(files).map(f => f.id)).toEqual(['b', 'a', 'old hub'])
    expect(files[0].id).toBe('a')
    const close = [{ id: 'first', savedAt: '2027-01-01T12:30:05.0001Z' }, { id: 'second', savedAt: '2027-01-01T12:30:05.0009Z' }, { id: 'same', savedAt: '2027-01-01T12:30:05.0009Z' }]
    expect(newestFirst(close).map(f => f.id)).toEqual(['second', 'same', 'first'])
    expect([files[0], files[1], { savedAt: 'bad' }, { savedAt: null }, null].map(hasTime)).toEqual([true, false, false, false, false])
  })
})
