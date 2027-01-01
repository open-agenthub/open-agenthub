import { reactive, watch } from 'vue'
import { sessionCapabilities } from './access.js'
import { attachmentErrorMessage } from './attachments.js'
import { collectStarts, checkDelivery, findStart } from './start-blobs.js'

// Owned by the application, so changing the selected session never interrupts a transfer.
export function startUploads(sessions, api, auth, refresh) {
  const transfers = reactive(new Map())
  const owner = auth.startOwner
  // The page may have closed after the last PUT, before the hub confirmed delivery.
  void collectStarts().then(() => {
    if (owner && auth.isAuthenticated && auth.startOwner === owner) return findStart(owner, null, api)
  })
  watch(sessions, list => {
    const waiting = list.filter(session => session.waitingForFiles && sessionCapabilities(session).canManage)
    for (const [id, transfer] of transfers) {
      if (waiting.some(session => session.id === id)) continue
      transfers.delete(id)
      if (transfer.key) void checkDelivery(owner, transfer.key, id, api)
    }
    for (const session of waiting) {
      const id = session.id
      if (!transfers.has(id)) transfers.set(id, { id, busy: false, error: '', state: null })
      const transfer = transfers.get(id)
      if (session.phase !== 'Running') transfer.attempted = false
      // The runtime can report an unreadable file after the last PUT succeeded.
      if (session.waitingForFiles.readFailed && !transfer.readFailed) transfer.attempted = false
      transfer.readFailed = session.waitingForFiles.readFailed
      if (session.phase === 'Running' && !transfer.attempted) {
        transfer.attempted = true
        void deliver(transfer)
      }
    }
  }, { immediate: true })

  async function deliver(transfer, action, replacement) {
    if (!transfer || transfer.busy || auth.startOwner !== owner) return
    const { id } = transfer
    transfer.busy = true
    transfer.error = ''
    // A second tab reads the remaining slots only after the first tab finishes.
    const run = async () => {
      if (transfers.get(id) !== transfer || owner !== auth.startOwner) return
      if (action) {
        transfer.state = await api.decideStartFiles(id, action, transfer.state.revision)
        return
      }
      const state = transfer.state = await api.startFiles(id)
      const local = await findStart(owner, id, api)
      if (local) transfer.key = local.key
      transfer.unsaved = local?.unsaved
      if (state.released || state.confirmed || state.readFailed && !replacement) return
      const matches = local?.files.length === state.files.length && state.files.every(({ spec }, i) =>
        spec.name === local.files[i].name && spec.size === local.files[i].size)
      for (const [index, slot] of state.files.entries()) {
        if (slot.id && slot.id !== state.failedId) continue
        if (Date.parse(slot.uploadUntil) > Date.now()) continue
        if (transfers.get(id) !== transfer || owner !== auth.startOwner) return
        const file = replacement?.index === index ? replacement.file : matches && local.files[index]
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
        !transfer.state?.files.some(slot => Date.parse(slot.uploadUntil) > Date.now()))
        transfer.error = 'The file list changed or another upload is in progress. Check the list and retry in a minute.'
    } finally {
      transfer.current = ''
      transfer.busy = false
      void refresh()
    }
  }
  return { transfers, deliver }
}
