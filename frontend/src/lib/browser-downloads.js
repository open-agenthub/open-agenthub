import { computed, inject, onBeforeUnmount, provide, ref, watch } from 'vue'
import { api } from '../api.js'

const key = Symbol('browser downloads')
export const useDownloads = () => inject(key, null)

// The chat, viewer and return bar share one list, even when the browser is in a separate window.
export function provideDownloads(props, open) {
  const items = ref([])
  const uploads = ref([])
  const sites = ref([])
  const pending = ref(false)
  const error = ref('')
  const active = computed(() => items.value.find(row => row.viewer && row.state === 'armed'))
  let timer, revision = 0, receiptRead = 0

  async function readSites(id, current) {
    if (!props.canWrite || props.session.sharedBy || !api.browserUploads) return
    const read = ++receiptRead
    const selections = await api.browserUploads(id).catch(() => null)
    if (current !== revision || read !== receiptRead) return
    if (selections) uploads.value = Array.isArray(selections) ? selections : selections.uploads
    if (Array.isArray(selections?.sites)) sites.value = selections.sites
    else if (props.session.mode !== 'Scheduled' && props.session.browser?.phase !== 'Running') {
      // An older replica returns only the receipts. Keep Remove available
      // until an authoritative list arrives, even after the browser stops.
      timer = setTimeout(() => readSites(id, current), 15000)
    }
  }

  async function refresh() {
    if (pending.value) return
    const current = ++revision
    clearTimeout(timer)
    if (props.sharedToken) return
    if (!props.session.browser) {
      if (sites.value.length || props.session.mode === 'Scheduled') await readSites(props.session.id, current)
      return
    }
    const id = props.session.id
    // A missing download history must not hide a successful permission read.
    const siteRead = readSites(id, current)
    const rows = await api.browserDownloads?.(id).catch(() => null)
    if (current !== revision) return
    if (Array.isArray(rows)) items.value = rows
    await siteRead
    if (current !== revision || props.session.browser?.phase !== 'Running') return
    timer = setTimeout(refresh, document.hidden ? 15000 : active.value ? 1000 : 3000)
  }

  async function toggle() {
    if (pending.value || !props.canWrite || props.sharedToken) return
    const current = ++revision
    clearTimeout(timer)
    const id = props.session.id
    error.value = ''
    pending.value = true
    try {
      const result = await api.armBrowserDownload(id, active.value?.transferId)
      if (current !== revision) return
      if (result?.error === 'download_busy') error.value = 'Another download is in progress.'
      else if (!result?.value) error.value = 'Check the active browser tab and try again.'
      else if (result.value.cancelled) items.value = items.value.filter(item => item !== active.value)
      else items.value = [{ transferId: result.value.transferId, viewer: true, state: 'armed' }, ...items.value]
    } catch {
      if (current === revision) error.value = 'Could not change download settings. Try again.'
    } finally {
      if (current === revision) { pending.value = false; void refresh() }
    }
  }

  const access = [() => props.session.id, () => props.session.owner, () => props.sharedToken,
    () => props.canWrite, () => props.session.sharedBy]
  watch(access, () => { sites.value = [] }, { flush: 'sync' })
  // The page can sleep through an entire run and wake up in the same phase.
  const refreshReceipts = () => {
    if (!props.sharedToken) void readSites(props.session.id, revision)
  }
  const visible = () => {
    if (!document.hidden && props.session.mode === 'Scheduled') refreshReceipts()
  }
  document.addEventListener('visibilitychange', visible)
  onBeforeUnmount(() => document.removeEventListener('visibilitychange', visible))
  const context = [...access, () => props.session.browser?.phase, () => props.session.phase,
    () => props.session.executionGeneration, () => props.session.podIp, () => props.session.mode]
  const activity = () => props.session.mode === 'Scheduled' ? props.session.lastActivityAt : null
  watch([...context, activity], (now, before) => {
    // Activity alone does not reset downloads or interrupt a viewer action.
    if (before.length && context.every((_, i) => now[i] === before[i])) return refreshReceipts()
    items.value = []
    uploads.value = []
    error.value = ''
    pending.value = false
    void refresh()
  }, { immediate: true, flush: 'sync' })
  onBeforeUnmount(() => { revision++; clearTimeout(timer) })
  provide(key, { items, uploads, active, pending, error, toggle, open })
  return { error, uploads, sites, refresh }
}
