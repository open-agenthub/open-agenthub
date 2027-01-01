import { reactive, watch } from 'vue'
import { hubNow } from './clock.js'
import { sessionCapabilities } from './access.js'
import { attachmentErrorMessage } from './attachments.js'
import { collectStarts, checkDelivery, findStart, replaceStartFile, discardStart } from './start-blobs.js'

// Owned by the application, so changing the selected session never interrupts a transfer.
export function startUploads(sessions, api, auth, refresh) {
  const transfers = reactive(new Map())
  const owner = auth.startOwner
  // Keep only identifiers while the session is absent. A later list refresh
  // can confirm delivery even when another tab completed the upload.
  const pending = new Map()
  function track(id, key) {
    if (!pending.has(id)) pending.set(id, { key, next: 0, delay: 250, end: Date.now() + 86400000 })
  }
  async function check(id, item) {
    item.next = Infinity
    if (await checkDelivery(owner, item.key, id, api)) pending.delete(id)
    else {
      await api.createdSession(item.key).catch(async error => {
        if (error.status === 410) {
          await discardStart(owner, item.key)
          pending.delete(id)
        }
      })
      item.next = Date.now() + item.delay
      item.delay = Math.min(300000, item.delay * 2)
    }
  }
  // The page may have closed after the last PUT, before the hub confirmed delivery.
  void collectStarts().then(() => {
    if (owner && auth.isAuthenticated && auth.startOwner === owner) return findStart(owner, null, api, track)
  })
  watch(sessions, list => {
    const waiting = list.filter(session => session.waitingForFiles && sessionCapabilities(session).canManage)
    for (const [id, transfer] of transfers) {
      if (waiting.some(session => session.id === id)) continue
      transfers.delete(id)
      if (transfer.key) track(id, transfer.key)
    }
    for (const [id, item] of pending) {
      if (Date.now() >= item.end || owner !== auth.startOwner) pending.delete(id)
      else if (Date.now() >= item.next && !waiting.some(s => s.id === id)) void check(id, item)
    }
    for (const session of waiting) {
      const id = session.id
      if (!transfers.has(id)) transfers.set(id, { id, busy: false, error: '', state: null })
      const transfer = transfers.get(id)
      // Recheck the lease on the regular list refresh. A closed tab cannot
      // finish the transfer, while a live one may have renewed the lease.
      if (session.phase !== 'Running' || transfer.retryAt <= hubNow()) transfer.attempted = false
      // The runtime can report an unreadable file after the last PUT succeeded.
      if (session.waitingForFiles.readFailed && !transfer.readFailed) transfer.attempted = false
      transfer.readFailed = session.waitingForFiles.readFailed
      if (session.phase === 'Running' && !transfer.attempted) {
        transfer.attempted = true
        void deliver(transfer, null, null, true)
      }
    }
  }, { immediate: true })

  async function deliver(transfer, action, replacement, automatic = false) {
    if (!transfer || transfer.busy || auth.startOwner !== owner) return
    const { id } = transfer
    transfer.busy = true
    transfer.error = ''
    transfer.retryAt = undefined
    // A second tab reads the remaining slots only after the first tab finishes.
    const run = async () => {
      if (transfers.get(id) !== transfer || owner !== auth.startOwner) return
      if (action) {
        transfer.state = await api.decideStartFiles(id, action, transfer.state.revision)
        return
      }
      let local
      if (replacement) {
        const { index, file } = replacement
        const spec = transfer.state?.files[index]?.spec
        if (!spec || file.name !== spec.name || file.size !== spec.size) {
          transfer.error = 'Choose the original file with the name and size shown.'
          return
        }
        // A missing draft (for example after handover) or a rejected write
        // must never let Retry substitute an older file of the same size.
        transfer.chooseAgain ??= new Set()
        transfer.chooseAgain.add(index)
        if (!transfer.key) {
          local = await findStart(owner, id, api)
          if (local) transfer.key = local.key
        }
        if (transfer.key) {
          try {
            if (await replaceStartFile(owner, transfer.key, index, file)) transfer.chooseAgain.delete(index)
          } catch {
            transfer.error = 'Could not save this replacement. Choose the file again before retrying.'
            return
          }
        }
      }
      const state = transfer.state = await api.startFiles(id)
      local ??= await findStart(owner, id, api)
      if (local) transfer.key = local.key
      transfer.unsaved = local?.unsaved
      if (state.released || state.confirmed || state.readFailed && !replacement) return
      const matches = local?.files.length === state.files.length && state.files.every(({ spec }, i) =>
        local.files[i] === null || (spec.name === local.files[i].name && spec.size === local.files[i].size))
      for (const [index, slot] of state.files.entries()) {
        if (slot.id && slot.id !== state.failedId) continue
        // Only background attempts defer to the timestamp. On Retry the hub
        // decides, even when the browser has no usable Date header.
        if (automatic && Date.parse(slot.uploadUntil) > hubNow()) continue
        if (transfers.get(id) !== transfer || owner !== auth.startOwner) return
        const file = replacement?.index === index ? replacement.file : matches && !transfer.chooseAgain?.has(index) && local.files[index]
        if (!file || file.name !== slot.spec.name || file.size !== slot.spec.size) {
          transfer.error = file ? 'Choose the original file with the name and size shown.'
            : 'Choose each missing file again, or start without it.'
          continue
        }
        transfer.current = file.name
        await api.uploadStartFile(id, index, file)
        transfer.state = await api.startFiles(id)
      }
    }
    try {
      if (navigator.locks?.request) await navigator.locks.request('start-files:' + id, run)
      else await run()
    } catch (error) {
      transfer.state = await api.startFiles(id).catch(() => null)
      if (error.status !== 409) transfer.error = attachmentErrorMessage(error)
      else if (!transfer.state?.confirmed && !transfer.state?.released &&
        !transfer.state?.files.some(slot => Date.parse(slot.uploadUntil) > hubNow()))
        transfer.error = 'The file list changed or another upload is in progress. Check the list and retry in a minute.'
    } finally {
      const state = transfer.state
      if (state && !state.confirmed && !state.released && !state.readFailed) {
        const leases = state.files.map(slot => Date.parse(slot.uploadUntil)).filter(until => until > hubNow())
        if (leases.length) transfer.retryAt = Math.min(...leases)
      }
      transfer.current = ''
      transfer.busy = false
      void refresh()
    }
  }
  return { transfers, deliver }
}
