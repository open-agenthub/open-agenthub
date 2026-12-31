import { describe, expect, it } from 'vitest'
import { attachmentErrorMessage, createAttachmentQueue, validateAttachmentBatch } from './attachments.js'

const png = (name = 'shot.png', size = 12, lastModified = 1) =>
  new File([new Uint8Array(size)], name, { type: 'image/png', lastModified })

describe('chat attachments', () => {
  it('accepts SVG and rejects duplicate and oversized batches before reserving', () => {
    expect(validateAttachmentBatch([new File(['x'], 'x.svg', { type: 'image/svg+xml' })]).accepted).toHaveLength(1)
    expect(validateAttachmentBatch([png(), png()]).accepted).toHaveLength(1)
    expect(validateAttachmentBatch(Array.from({ length: 6 }, (_, i) => png(`${i}.png`))).errors[0].code)
      .toBe('too_many_files')
    expect(validateAttachmentBatch([png('huge.png', 20 * 1024 * 1024 + 1)]).errors[0].code)
      .toBe('file_too_large')
  })

  it('distinguishes browser limits, ingress rejections and session quotas', async () => {
    const image = { name: 'image.png', type: 'image/png', size: 20 * 1024 * 1024 }
    expect(validateAttachmentBatch([image]).accepted).toHaveLength(1)
    expect(validateAttachmentBatch([{ ...image, size: image.size + 1 }]).errors[0].message).toContain('20 MiB')
    const queue = createAttachmentQueue({ sessionId: 's1', api: {
      reserveSessionFile: async () => ({ file: { id: 'f1' }, upload: { kind: 'proxy', url: '/upload' } }),
      uploadSessionFile: async () => { throw Object.assign(new Error('413 <html>Too Large</html>'), { status: 413 }) }
    } })
    const [item] = queue.add([image])
    await item.promise
    expect(item.error).toContain('too large for the server')
    expect(item.error).not.toContain('20 MiB')
    expect(attachmentErrorMessage({ code: 'session_file_bytes_exceeded' })).toContain('storage limit')
    expect(attachmentErrorMessage({ code: 'session_file_count_exceeded' })).toContain('file limit')
    expect(attachmentErrorMessage({ status: 413, body: { code: 'attachment_bytes_exceeded' } })).toContain('message size')
    expect(attachmentErrorMessage({ status: 502 })).toBe('Upload failed. Try again.')
  })

  it('accepts MP4 and WebM video, held to the message limit like any upload', () => {
    const video = (name, type, size = 12) => new File([new Uint8Array(size)], name, { type })
    expect(validateAttachmentBatch([video('demo.mp4', 'video/mp4'), video('demo.webm', 'video/webm')]).accepted)
      .toHaveLength(2)
    expect(validateAttachmentBatch([video('demo.mov', 'video/quicktime')]).accepted).toHaveLength(1)
    expect(validateAttachmentBatch([video('demo.mp4', 'video/webm')]).errors[0].code).toBe('content_type_mismatch')
    // Above the document limit is fine for a video; above the message limit is not.
    const big = { name: 'demo.mp4', type: 'video/mp4', size: 50 * 1024 * 1024 + 1, lastModified: 1 }
    expect(validateAttachmentBatch([big]).errors[0].code).toBe('message_too_large')
  })

  it('uploads, completes, retries, and deletes the completed file on removal', async () => {
    let fail = true
    const calls = []
    const api = {
      reserveSessionFile: async () => ({ file: { id: 'f1' }, upload: { kind: 'proxy', url: '/upload' } }),
      uploadSessionFile: async () => { if (fail) throw Object.assign(new Error('failed'), { code: 'upload_failed' }) },
      completeSessionFile: async () => ({ id: 'f1', name: 'shot.png', mimeType: 'image/png', size: 12, state: 'Ready' }),
      deleteSessionFile: async (...args) => calls.push(args),
      cancelSessionFileUpload: async () => { throw new Error('a completed file is deleted, not cancelled') }
    }
    const queue = createAttachmentQueue({ sessionId: 's1', api })
    const [item] = queue.add([png()])
    await item.promise
    expect(item.state).toBe('failed')
    fail = false
    await queue.retry(item.key)
    expect(item).toMatchObject({ state: 'ready', id: 'f1' })
    await queue.remove(item.key)
    expect(calls).toEqual([['s1', 'f1']])
  })

  it('cleans up a reservation that finishes after the user removes the item', async () => {
    let finishReservation
    const deleted = []
    const api = {
      reserveSessionFile: () => new Promise(resolve => { finishReservation = resolve }),
      uploadSessionFile: async () => { throw new Error('must not upload') },
      completeSessionFile: async () => { throw new Error('must not complete') },
      deleteSessionFile: async () => { throw new Error('a reservation is cancelled, not deleted') },
      cancelSessionFileUpload: async (...args) => deleted.push(args)
    }
    const queue = createAttachmentQueue({ sessionId: 's1', api })
    const [item] = queue.add([png()])
    await Promise.resolve()
    const removal = queue.remove(item.key)
    finishReservation({
      file: { id: 'late-id' },
      upload: { kind: 'proxy', url: '/upload' }
    })
    await Promise.all([item.promise, removal])
    expect(deleted).toEqual([['s1', 'late-id']])
  })

  it('lets go of a finished upload when the queue is torn down, and still cancels one in flight', async () => {
    const deleted = []
    let finishUpload
    const api = {
      reserveSessionFile: async (_session, request) => ({
        file: { id: `f-${request.name}` }, upload: { kind: 'proxy', url: '/upload' }
      }),
      uploadSessionFile: async (_upload, file) => {
        if (file.name === 'slow.png') await new Promise(resolve => { finishUpload = resolve })
      },
      completeSessionFile: async (_session, id) =>
        ({ id, name: 'done.png', mimeType: 'image/png', size: 12, state: 'Ready' }),
      deleteSessionFile: async () => { throw new Error('a finished upload must stay') },
      cancelSessionFileUpload: async (...args) => deleted.push(args)
    }
    const queue = createAttachmentQueue({ sessionId: 's1', api })
    const [done] = queue.add([png('done.png')])
    await done.promise
    expect(done.state).toBe('ready')

    const [slow] = queue.add([png('slow.png', 12, 2)])
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(slow.id).toBe('f-slow.png')

    await queue.cancelAll()
    expect(deleted).toEqual([['s1', 'f-slow.png']])
    finishUpload?.()
    await slow.promise
  })

  it('deletes the file when its upload completed between the removal and the cancel', async () => {
    let finishComplete
    const calls = []
    const api = {
      reserveSessionFile: async () => ({ file: { id: 'f1' }, upload: { kind: 'proxy', url: '/upload' } }),
      uploadSessionFile: async () => {},
      completeSessionFile: () => new Promise(resolve => { finishComplete = resolve }),
      cancelSessionFileUpload: async (...args) => {
        calls.push(['cancel', ...args])
        throw Object.assign(new Error('409'), { status: 409, code: 'file_upload_complete' })
      },
      deleteSessionFile: async (...args) => calls.push(['delete', ...args])
    }
    const queue = createAttachmentQueue({ sessionId: 's1', api })
    const [item] = queue.add([png()])
    await new Promise(resolve => setTimeout(resolve, 0))
    const removal = queue.remove(item.key)
    finishComplete({ id: 'f1', name: 'shot.png', state: 'Ready' })
    await Promise.all([item.promise, removal])
    expect(calls).toEqual([['cancel', 's1', 'f1'], ['delete', 's1', 'f1']])
  })

  it('maps stable backend errors to useful copy', () => {
    expect(attachmentErrorMessage({ code: 'content_type_mismatch' }))
      .toBe('File content does not match its type.')
  })
})
