import { fleetLabel, parseFleetMessage } from './pending-messages.js'
const SPINNER_GLYPHS = new Set(['*', '·', '…', '✢', '✣', '✳', '✶', '✻', '✽'])
const ELAPSED_TOKENS = /^(?:[*·…✢✣✳✶✻✽]\s*)*\d+s\s*·\s*↓\s*\d+(?:\.\d+)?\s*[kKmM]?\s*tokens\)?$/u
const MAX_SHORT_CODE_POINTS = 12
const MIN_SHORT_BURST = 4
const MAX_PACKED_CODE_POINTS = 1200
const MAX_PACKED_BLOCKS = 20

function codePointLength(value) {
  let length = 0
  for (const _char of value) length += 1
  return length
}

function hasAtMostCodePoints(value, maximum) {
  let length = 0
  for (const _char of value) {
    length += 1
    if (length > maximum) return false
  }
  return true
}

function isSpinnerOnly(value) {
  for (const char of value) {
    if (!SPINNER_GLYPHS.has(char) && !/\s/u.test(char)) return false
  }
  return true
}

function baseTranscriptBlocks(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
  const blocks = []
  let current = []
  let blankRun = 0

  const finishBlock = () => {
    if (current.length) blocks.push(current.join('\n'))
    current = []
  }

  for (const line of lines) {
    if (line.trim() === '') {
      blankRun += 1
      continue
    }

    if (blankRun >= 2) finishBlock()
    current.push(line)
    blankRun = 0
  }

  finishBlock()
  return blocks
}

function isKnownTransient(block) {
  const value = block.trim()
  if (!value || value.includes('\n')) return false
  return isSpinnerOnly(value) || ELAPSED_TOKENS.test(value)
}

function isShortBlock(block) {
  const value = block.trim()
  const nonEmptyLines = value.split('\n').filter(line => line.trim() !== '').length
  return nonEmptyLines <= 2 && hasAtMostCodePoints(value, MAX_SHORT_CODE_POINTS)
}

function suppressShortBursts(blocks) {
  const retained = []
  let shortRun = []

  const flush = () => {
    if (shortRun.length < MIN_SHORT_BURST) retained.push(...shortRun)
    shortRun = []
  }

  for (const block of blocks) {
    if (isShortBlock(block)) shortRun.push(block)
    else {
      flush()
      retained.push(block)
    }
  }

  flush()
  return retained
}

function deduplicateAdjacent(blocks) {
  const retained = []
  const fingerprint = block => block.trim().replace(/\s+/gu, ' ')

  for (const block of blocks) {
    if (retained.length && fingerprint(retained.at(-1)) === fingerprint(block)) {
      retained[retained.length - 1] = block
    } else retained.push(block)
  }

  return retained
}

function packBlocks(blocks) {
  const packed = []
  let current = []
  let currentLength = 0

  const flush = () => {
    if (current.length) packed.push(current.join('\n\n'))
    current = []
    currentLength = 0
  }

  for (const block of blocks) {
    const blockLength = codePointLength(block)
    const separatorLength = current.length ? 2 : 0
    const nextLength = currentLength + separatorLength + blockLength
    if (current.length && (current.length >= MAX_PACKED_BLOCKS || nextLength > MAX_PACKED_CODE_POINTS)) flush()
    if (current.length) currentLength += 2
    current.push(block)
    currentLength += blockLength
  }

  flush()
  return packed
}

export function toTranscriptBlocks(text) {
  const meaningful = baseTranscriptBlocks(text).filter(block => !isKnownTransient(block))
  return packBlocks(deduplicateAdjacent(suppressShortBursts(meaningful)))
}

const ROLE_LABELS = { boundary: 'Conversation cleared', user: 'User', assistant: 'Agent', tool: 'Tool', result: 'Result', note: 'Note' }

export function entryLabel(entry) {
  if (entry.role === 'boundary' && entry.text === 'Earlier messages could not be joined') return entry.text
  if (entry.role === 'tool' && entry.tool) return `Tool · ${entry.tool}`
  return ROLE_LABELS[entry.role] || entry.role
}

export function conversationState(page) {
  return {
    source: page.source, conversationId: page.conversationId, entries: page.entries || [], text: page.text || '',
    offset: page.offset ?? 0, nextOffset: page.nextOffset, length: page.length
  }
}

// Folds a polled page into what the tab already holds, or returns null when the cursor the
// page was fetched with no longer means what it did: `length` went down (the server's copy was
// trimmed or replaced — the same signal TranscriptPage gives its pollers), the source switched
// (a native transcript appeared after the tab opened on the scrollback), or the server clamped
// the offset. In all three cases the only honest answer is to reload from the start; appending
// would stitch two different histories together.
export function mergeConversationPage(current, page) {
  if (!current || current.source !== page.source || current.conversationId !== page.conversationId) return null
  if (page.length < current.length || page.offset !== current.nextOffset) return null
  const next = conversationState(page)
  next.offset = current.offset
  if (page.source === 'native') next.entries = current.entries.concat(next.entries)
  else next.text = current.text + next.text
  return next
}

// What the Workspace renders from one conversation page. A native page carries the
// provider's own turns and needs no guessing; the scrollback fallback goes through the
// terminal heuristics above, which exist only because terminal output has no roles.
export function toTranscriptItems(page) {
  if (!page) return []
  if (page.source === 'native') {
    return (page.entries || []).map(entry => {
      // A fleet message reaches the CLI as a user turn headed with its sender (#186); shown as
      // the person's own words, it read as if they had written the peer's report.
      const fleet = entry.role === 'user' ? parseFleetMessage(entry.text) : null
      if (fleet) return { role: 'fleet', label: fleetLabel(fleet), text: fleet.body, at: entry.at || null }
      return { role: entry.role, label: entryLabel(entry), text: entry.text, at: entry.at || null, ...(entry.tool ? { tool: entry.tool } : {}),
        ...(entry.callId ? { callId: entry.callId } : {}), ...(entry.notice ? { notice: entry.notice } : {}), ...(entry.attachments?.length ? { attachments: entry.attachments } : {}) }
    })
  }
  return toTranscriptBlocks(page.text).map(block => ({ role: 'terminal', label: 'Terminal', text: block }))
}
