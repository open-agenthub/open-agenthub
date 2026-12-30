import { computed, ref, watch } from 'vue'
import { api } from '../api.js'
import { FLEET_WAITING, fleetLabel, pendingFleetMessages } from './pending-messages.js'

// The conversation, panel and queue share a single poll and one in-flight action per row.
// Dismissing a reminder is local. It cannot remove a message from the agent's real inbox.
export function useMessageQueue({ session, manages, sent, canCompose, interrupt }) {
  const messages = ref([])
  const dismissed = ref(new Set())
  const busy = ref({})
  const notes = ref({})
  const error = ref('')
  const loaded = ref(false)
  const open = ref(false)
  let revision = 0
  watch([() => session().id, manages], () => {
    revision++
    messages.value = []
    dismissed.value = new Set()
    notes.value = {}
    busy.value = {}
    open.value = false
    loaded.value = false
    error.value = ''
  }, { flush: 'sync' })

  async function refreshMessages() {
    if (!manages.value) return
    const request = ++revision
    try {
      const result = await api.listSessionMessages(session().id)
      if (request !== revision) return
      messages.value = pendingFleetMessages(result)
      loaded.value = true
      error.value = ''
    } catch {
      if (request === revision) error.value = 'Could not refresh the queue. Retrying…'
    }
  }

  const queue = computed(() => {
    const push = manages.value && session().phase === 'Running'
    return [
      ...sent.value.map(entry => ({ key: entry.id, kind: 'sent', label: 'You', state: 'sent, waiting for the agent to take it',
        text: entry.text, at: entry.at, interruptSend: canCompose.value })),
      ...messages.value.map(m => ({ key: 'fleet-' + m.id, kind: 'fleet', label: fleetLabel(m), state: FLEET_WAITING,
        text: m.body, at: m.createdAt, sendNow: push, interruptSend: push }))
    ].map(entry => ({ ...entry, dismissible: true, busy: busy.value[entry.key], note: notes.value[entry.key] }))
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  })
  const pendingItems = computed(() => queue.value.filter(row => !dismissed.value.has(row.key)))
  const visibleMessages = computed(() => messages.value.filter(m => !dismissed.value.has('fleet-' + m.id)))
  function dismissPending(key) { dismissed.value.add(key) }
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
        messages.value = messages.value.filter(m => 'fleet-' + m.id !== key)
      } else {
        notes.value[key] = 'Could not be delivered now. It keeps waiting for the agent.'
      }
      await refreshMessages()
    } catch (e) {
      if (actions !== busy.value) return
      if (e.status === 409) await refreshMessages()
      else notes.value[key] = e?.message || 'The message could not be sent.'
    } finally {
      delete actions[key]
    }
  }

  return { open, queue, pendingItems, visibleMessages, refreshMessages, sendPendingNow, dismissPending, dismissMessage, error, loaded }
}
