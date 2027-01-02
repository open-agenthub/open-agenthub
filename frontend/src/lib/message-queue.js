import { computed, ref, watch } from 'vue'
import { heldQueues, sending, sendErrors, workspaceQueues } from './session-drafts.js'
import { api } from '../api.js'
import { canPushMessage } from './status.js'
import { FLEET_WAITING, fleetLabel, pendingFleetMessages } from './pending-messages.js'

// The conversation, panel and queue share a single poll and one in-flight action per row.
// Dismissing a reminder is local. It cannot remove a message from the agent's real inbox.
function composerItems(id, sent, canCompose, draft) {
  const flight = sending.get(id)
  const waiting = workspaceQueues.get(id) || []
  const local = waiting.map(item => ({
    key: 'local-' + item.id, kind: flight?.item === item ? 'sending' : 'queued',
    held: heldQueues.has(id), at: item.at, label: 'You', text: item.text || 'Attachment only', attachments: item.attachments?.length
  }))
  if (flight && !flight.item) local.unshift({
    key: 'direct', at: flight.at, kind: 'sending', label: 'You', text: flight.text || 'Attachment only', attachments: flight.keys?.length
  })
  if (draft && !flight) local.unshift({
    key: 'restored', kind: 'failed', label: 'You · Current draft', draft,
    text: draft.text || (draft.attachments ? 'Attachment only' : 'Empty draft'),
    attachments: draft.attachments, retry: canCompose && draft.ready && draft.hasContent
  })
  return sent.map(entry => ({ key: entry.id, kind: 'sent', label: 'You', state: 'sent, waiting for the agent to take it',
    text: entry.text || 'Attachment only', attachments: entry.fileIds?.length, at: entry.at, interruptSend: canCompose })).concat(local)
}

function order(item) {
  if (item.kind === 'failed' || item.kind === 'sending') return -Infinity
  return item.at ? Date.parse(item.at) : Infinity
}

export function useMessageQueue({ session, manages, sent, saveSent, canCompose, composer, interrupt }) {
  const messages = ref([])
  const dismissed = ref(new Set())
  const busy = ref({})
  const notes = ref({})
  const error = ref('')
  const loaded = ref(false)
  const open = ref(false)
  const offset = ref(0)
  const total = ref(0)
  const pageSize = ref(200)
  const count = computed(() => total.value + queue.value.length - messages.value.length)
  let revision = 0
  watch([() => session().id, manages], () => {
    revision++
    messages.value = []
    offset.value = 0
    total.value = 0
    dismissed.value = new Set()
    notes.value = {}
    busy.value = {}
    open.value = false
    loaded.value = false
    error.value = ''
  }, { flush: 'sync' })

  async function refreshMessages(start = offset.value) {
    if (!manages.value) return
    const request = ++revision
    try {
      const result = await api.listSessionMessages(session().id, start)
      if (request !== revision) return
      // During a rolling upgrade the previous backend still returns the recent array.
      const rows = pendingFleetMessages(result?.items || result)
      if (!rows.length && start > 0) return refreshMessages(0)
      messages.value = rows
      offset.value = start
      total.value = result?.total ?? rows.length
      pageSize.value = result?.pageSize ?? 200
      loaded.value = true
      error.value = ''
    } catch {
      if (request === revision) error.value = 'Could not refresh the queue. Retrying…'
    }
  }

  const queue = computed(() => {
    const push = manages.value && session().phase === 'Running' && canPushMessage(session())
    return [
      ...composerItems(session().id, sent.value, canCompose.value && session().phase === 'Running', composer.value?.failedDraft),
      ...messages.value.map(m => ({ key: 'fleet-' + m.id, kind: 'fleet', label: fleetLabel(m), state: FLEET_WAITING,
        text: m.body, at: m.createdAt, sendNow: push, interruptSend: push }))
    ].map(entry => ({ ...entry, dismissible: true, busy: busy.value[entry.key], note: notes.value[entry.key] }))
      .sort((a, b) => order(a) - order(b))
  })
  const pendingItems = computed(() => queue.value.filter(row => (row.kind === 'sent' || row.kind === 'fleet') && !dismissed.value.has(row.key)))
  const visibleMessages = computed(() => messages.value.filter(m => !dismissed.value.has('fleet-' + m.id)))
  function dismissPending(key) {
    // The local reminder can outlive a transcript match. Hub rows still await real delivery.
    if (!sent.value.some(entry => entry.id === key)) return dismissed.value.add(key)
    sent.value = sent.value.filter(entry => entry.id !== key)
    saveSent()
  }
  function dismissMessage(id) { dismissPending('fleet-' + id) }

  async function sendPendingNow(key, { interrupt: stop = false } = {}) {
    const row = queue.value.find(item => item.key === key)
    if (!row || row.busy || !(stop ? row.interruptSend : row.sendNow)) return
    const id = session().id
    const actions = busy.value
    actions[key] = true
    delete notes.value[key]
    try {
      // The CLI already holds composer text. Interrupt its turn without submitting a second copy.
      if (row.kind === 'sent') return await interrupt()
      const result = await api.pushSessionMessage(id, key.slice('fleet-'.length), { interrupt: stop })
      if (actions !== busy.value) return
      if (['injected', 'mod'].includes(result?.deliveredVia)) {
        const remaining = messages.value.filter(m => 'fleet-' + m.id !== key)
        total.value -= messages.value.length - remaining.length
        messages.value = remaining
      } else {
        notes.value[key] = result?.reason === 'dialog_open'
          ? 'Message still queued. Answer the open dialog in the session first.'
          : result?.note || 'Could not be delivered now. It keeps waiting for the agent.'
      }
      await refreshMessages()
    } catch (e) {
      if (actions !== busy.value) return
      if (e.status === 409) {
        notes.value[key] = 'Delivery is already in progress. Checking for confirmation…'
        await refreshMessages()
      }
      else notes.value[key] = e?.message || 'The message could not be sent.'
    } finally {
      delete actions[key]
    }
  }

  function closeQueue() {
    open.value = false
    if (offset.value) refreshMessages(0)
  }
  return { open, queue, count, closeQueue, offset, total, pageSize, pendingItems, visibleMessages, refreshMessages, sendPendingNow, dismissPending, dismissMessage, error: computed(() => error.value || (!composer.value?.failedDraft && !sending.has(session().id) ? sendErrors.get(session().id) : '')), loaded }
}
