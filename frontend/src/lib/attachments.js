const MIB = 1024 * 1024
export const ATTACHMENT_LIMITS = Object.freeze({
  maxFiles: 5,
  maxImageBytes: 20 * MIB,
  maxDocumentBytes: 50 * MIB,
  // The per-file ceiling the backend applies with object storage. In practice the message limit
  // below binds first: a browser upload goes through the ingress, whose default body size is 55m.
  maxVideoBytes: 100 * MIB,
  maxMessageBytes: 50 * MIB
})

const MIME_BY_EXTENSION = Object.freeze({
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm'
})

function maxBytes(mimeType) {
  if (mimeType.startsWith('image/')) return ATTACHMENT_LIMITS.maxImageBytes
  if (mimeType.startsWith('video/')) return ATTACHMENT_LIMITS.maxVideoBytes
  return ATTACHMENT_LIMITS.maxDocumentBytes
}

const COPY = Object.freeze({
  unsupported_file_type: 'This file type is not supported.',
  content_type_mismatch: 'File content does not match its type.',
  file_too_large: 'This file is too large for the server. Crop the image or choose a smaller file.',
  attachment_bytes_exceeded: 'Attachments exceed the server’s message size limit.',
  message_too_large: 'Attachments exceed the 50 MiB message limit.',
  too_many_files: 'You can attach up to 5 files.',
  duplicate_file: 'This file is already attached.',
  upload_unavailable: 'File upload is not available for this session.',
  session_file_count_exceeded: 'This session has reached its file limit. Delete unneeded files in Files or ask the agent to remove its own old uploads.',
  session_file_bytes_exceeded: 'This session has reached its storage limit. Delete unneeded files in Files or ask the agent to remove its own old uploads.',
  session_file_limit: 'This session has reached its file limit. Delete unneeded files in Files or ask the agent to remove its own old uploads.',
  session_storage_limit: 'This session has reached its storage limit. Delete unneeded files in Files or ask the agent to remove its own old uploads.',
  upload_failed: 'Upload failed. Try again.'
})

function extension(name) {
  const index = String(name).lastIndexOf('.')
  return index < 0 ? '' : String(name).slice(index).toLowerCase()
}

export function attachmentFingerprint(file) {
  return `${file.name}:${file.size}:${file.lastModified}:${file.type}`
}

function errorCode(error) {
  if (typeof error?.code === 'string') return error.code
  return typeof error?.body?.code === 'string' ? error.body.code : 'upload_failed'
}

export function attachmentErrorMessage(error) {
  // An ingress can reject the PUT with an HTML 413 before the API can return a code.
  // Its limit can be lower than the image limit checked in the composer.
  const code = errorCode(error)
  if (error?.status === 413 && code !== 'attachment_bytes_exceeded') return COPY.file_too_large
  return COPY[code] || COPY.upload_failed
}

export function validateAttachmentBatch(files, existing = []) {
  const accepted = []
  const errors = []
  const seen = new Set(existing.map(item => item.fingerprint).filter(Boolean))
  const candidates = Array.from(files || [])
  if (existing.length + candidates.length > ATTACHMENT_LIMITS.maxFiles) {
    return { accepted, errors: [{ code: 'too_many_files', message: COPY.too_many_files }] }
  }

  let total = existing.reduce((sum, item) => sum + (item.file?.size || item.size || 0), 0)
  for (const file of candidates) {
    const expectedMime = MIME_BY_EXTENSION[extension(file.name)]
    const fingerprint = attachmentFingerprint(file)
    const limit = maxBytes(expectedMime || 'application/octet-stream')
    let code = null
    if (expectedMime && file.type && file.type !== expectedMime) code = 'content_type_mismatch'
    else if (seen.has(fingerprint)) code = 'duplicate_file'
    else if (file.size > limit) code = 'file_too_large'
    else if (total + file.size > ATTACHMENT_LIMITS.maxMessageBytes) code = 'message_too_large'
    if (code) {
      const message = code === 'file_too_large'
        ? `This file exceeds the ${limit / MIB} MiB file limit.`
        : COPY[code]
      errors.push({ file, code, message })
    } else {
      accepted.push(file)
      seen.add(fingerprint)
      total += file.size
    }
  }
  return { accepted, errors }
}

let nextKey = 0

export function createAttachmentQueue({ sessionId, api, onChange = () => {} }) {
  const items = []
  const listeners = new Set([onChange])
  const changed = () => { for (const listener of listeners) listener(items) }
  // A queue can outlive the composer that shows it; the next one listens in its place.
  function listen(next) {
    listeners.add(next)
    return () => { listeners.delete(next) }
  }

  // The backend keeps cancelling an upload apart from deleting a file. A composer row removed
  // after its upload finished is an attachment the user chose not to send, so its file goes;
  // one removed earlier only gives up the reservation. Complete can land after the user's click
  // and before the cancel, which then answers file_upload_complete: the file exists after all and
  // is deleted as the user asked.
  async function cleanup(item) {
    if (!item.id || item.cleanupStarted) return
    item.cleanupStarted = true
    try {
      if (item.completed) await api.deleteSessionFile(sessionId, item.id)
      else {
        try {
          await api.cancelSessionFileUpload(sessionId, item.id)
        } catch (error) {
          if (error?.code !== 'file_upload_complete') throw error
          await api.deleteSessionFile(sessionId, item.id)
        }
      }
    } catch { /* a reserved file also expires server-side */ }
  }

  async function upload(item) {
    item.state = 'uploading'
    item.progress = 5
    item.error = ''
    item.controller = new AbortController()
    changed()
    try {
      if (!item.upload) {
        const reserved = await api.reserveSessionFile(sessionId, {
          name: item.file.name,
          mimeType: attachmentType(item.file),
          size: item.file.size,
          batchId: item.batchId
        })
        item.id = reserved.file.id
        item.upload = reserved.upload
      }
      if (item.state === 'cancelled') return await cleanup(item)
      item.progress = 35
      changed()
      await api.uploadSessionFile(item.upload, item.file, { signal: item.controller.signal })
      if (item.state === 'cancelled') return await cleanup(item)
      item.progress = 85
      changed()
      const ready = await api.completeSessionFile(sessionId, item.id)
      item.completed = true
      if (item.state === 'cancelled') return await cleanup(item)
      Object.assign(item, {
        id: ready.id,
        name: ready.name || item.file.name,
        mimeType: ready.mimeType || item.file.type,
        size: ready.size ?? item.file.size,
        state: 'ready',
        progress: 100,
        error: '',
        // Stored. A draft can wait for hours, and would hold up to 50 MiB in the tab.
        file: null
      })
    } catch (error) {
      if (item.state !== 'cancelled') {
        item.state = 'failed'
        item.error = attachmentErrorMessage(error)
      }
    } finally {
      item.controller = null
      changed()
    }
    return item
  }

  function add(files) {
    const { accepted, errors } = validateAttachmentBatch(files, items.filter(item => item.state !== 'cancelled'))
    const batchId = globalThis.crypto?.randomUUID?.() || `chat-${Date.now()}`
    const added = accepted.map(file => {
      const item = {
        key: `attachment-${++nextKey}`,
        fingerprint: attachmentFingerprint(file),
        file,
        name: file.name,
        mimeType: file.type,
        size: file.size,
        batchId,
        state: 'queued',
        progress: 0,
        error: ''
      }
      items.push(item)
      item.promise = upload(item)
      return item
    })
    for (const error of errors) {
      items.push({
        key: `attachment-${++nextKey}`,
        fingerprint: error.file ? attachmentFingerprint(error.file) : '',
        // Without the file: it is never uploaded, and the kept draft would hold its bytes in the tab.
        file: null,
        name: error.file?.name || 'Attachments',
        mimeType: error.file?.type || '',
        size: error.file?.size || 0,
        state: 'failed',
        progress: 0,
        error: error.message,
        validationError: true
      })
    }
    changed()
    return added
  }

  async function retry(key) {
    const item = items.find(candidate => candidate.key === key)
    if (!item || item.validationError || !item.file) return null
    item.promise = upload(item)
    return item.promise
  }

  async function remove(key) {
    const index = items.findIndex(candidate => candidate.key === key)
    if (index < 0) return
    const item = items[index]
    item.state = 'cancelled'
    item.controller?.abort()
    items.splice(index, 1)
    changed()
    await cleanup(item)
  }

  // Dropping a row without touching the server. A ready item is no longer the queue's to
  // delete: the bytes are stored and the record belongs to the session, so removing it here
  // would destroy a file the user had just added.
  function release(key) {
    const index = items.findIndex(candidate => candidate.key === key)
    if (index < 0) return
    items.splice(index, 1)
    changed()
  }

  // What tearing a row down means depends on how far it got. An upload still in flight owns a
  // reservation nobody else will clean up, so it has to be cancelled; a finished one is only
  // released.
  async function dismiss(key) {
    const item = items.find(candidate => candidate.key === key)
    if (item?.state === 'ready') return release(key)
    return remove(key)
  }

  // Rows that were already uploaded, handed back — a queued message's attachments returning to
  // the composer when the message could not be sent.
  function adopt(ready) {
    for (const item of ready) items.push({ ...item, key: `attachment-${++nextKey}`, state: 'ready', progress: 100, error: '' })
    changed()
  }

  function clearReady() {
    for (let index = items.length - 1; index >= 0; index -= 1) {
      if (items[index].state === 'ready') items.splice(index, 1)
    }
    changed()
  }

  // Called on unmount and when the session changes — neither is the user asking for a file to
  // go away, so finished uploads are only released. It used to delete them, which is how a file
  // uploaded in the Files pane vanished from the session as soon as the pane closed.
  async function cancelAll() {
    // Over a copy: remove() splices from items, and iterating the live array skips every
    // second entry, leaving half the reservations uncancelled.
    await Promise.all(items.slice().map(item => dismiss(item.key)))
  }

  return { items, listen, add, retry, remove, dismiss, release, adopt, clearReady, cancelAll }
}

// A file reaches a terminal-transport agent as its path pasted into the CLI (#148), and a CLI
// recognises a pasted path only when the paste is that path alone: a space or a quote in the name
// would need each CLI's own escaping. The session agent refuses such a path, so names are made
// safe before the upload. A clipboard image arrives as "image.png" every time; it gets a name
// that says when it was pasted, which is what a person looking through Files later has to go by.
const UNSAFE_NAME = /[^A-Za-z0-9._-]+/g

function stamp(date) {
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

export function terminalSafeFile(file, { pasted = false, now = new Date(), index = 0 } = {}) {
  const ext = extension(file.name) || ({ 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' })[file.type] || ''
  const base = pasted && /^image\.[a-z]+$/i.test(file.name)
    ? `pasted-image-${stamp(now)}${index ? '-' + (index + 1) : ''}`
    : String(file.name).slice(0, String(file.name).length - extension(file.name).length).replace(UNSAFE_NAME, '-').replace(/^[-.]+|-+$/g, '') || 'file'
  const name = base + ext.toLowerCase()
  if (name === file.name) return file
  return new File([file], name, { type: file.type, lastModified: file.lastModified })
}

// Uploads files outside a composer (a paste into the terminal) and resolves to their ids once
// every one is ready; the first failure rejects with the message the composer would show.
export async function uploadAttachmentFiles({ sessionId, api, files }) {
  const queue = createAttachmentQueue({ sessionId, api })
  const added = queue.add(files)
  const refused = queue.items.find(item => item.validationError)
  if (refused) throw new Error(refused.error)
  await Promise.all(added.map(item => item.promise))
  const failed = added.find(item => item.state !== 'ready')
  if (failed) throw new Error(failed.error || COPY.upload_failed)
  return added.map(item => item.id)
}

const TERMINAL_COPY = Object.freeze({
  501: 'This session runs an agent runtime from before terminal attachments. Upload the file in Files instead.',
  503: 'The agent is not running, so it cannot take attachments now.',
  422: 'This file name cannot be pasted into the agent. Rename the file and attach it again.'
})

// The session agent materializes the files and answers with the path each one is pasted into the
// CLI as (docs/terminal-clipboard.md). Resolves to those paths, in the order of the ids.
export async function terminalAttachmentPaths(api, sessionId, fileIds) {
  try {
    const result = await api.terminalAttachments(sessionId, fileIds)
    const byId = new Map((result?.attachments || []).map(file => [file.id, file.path]))
    const paths = fileIds.map(id => byId.get(id))
    if (paths.some(path => typeof path !== 'string' || !path.startsWith('/'))) throw new Error('invalid answer')
    return paths
  } catch (error) {
    throw new Error(TERMINAL_COPY[error?.status] || 'The attachments could not be handed to the agent.')
  }
}

export const attachmentType = file => MIME_BY_EXTENSION[extension(file.name)] || 'application/octet-stream'

export function composerFiles(list, pasted = false) {
  const now = new Date()
  return Array.from(list || [], (file, index) => terminalSafeFile(file, { pasted, now, index }))
}

// A spreadsheet selection can carry a picture of itself. Prefer the selected text.
export function pasteAttachments(event, add) {
  if (event.clipboardData?.getData('text/plain')) return
  const files = event.clipboardData?.files
  if (files?.length) {
    event.preventDefault()
    add(files, true)
  }
}

export function sizeLabel(bytes) {
  if (!Number.isFinite(bytes)) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KiB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}
