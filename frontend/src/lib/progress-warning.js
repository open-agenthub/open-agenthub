import { inject, provide, reactive, ref } from 'vue'

export function saveTime(value) {
  const date = new Date(value)
  if (!value || !Number.isFinite(date.getTime())) return ''
  const seconds = Math.max(0, (Date.now() - date.getTime()) / 1000)
  const [unit, scale] = seconds >= 86400 ? ['day', 86400] : seconds >= 3600 ? ['hour', 3600]
    : seconds >= 60 ? ['minute', 60] : ['second', 1]
  const age = new Intl.RelativeTimeFormat(undefined).format(-Math.floor(seconds / scale), unit)
  return `${date.toLocaleString()} (${age})`
}

const key = Symbol('progress warning')

// Whoever asks has disabled the pressed button by then. Once that is drawn the browser drops its focus,
// the dialog opens from the page itself and gives the focus back to that: a keyboard user who chose
// "Keep running" started over at the top of the page (#783). So the button is read before the first
// await, and focused after the caller has enabled it again, unless the focus has gone somewhere else.
async function keepingFocus(run) {
  const from = document.activeElement
  try { return await run() }
  finally { setTimeout(() => { if (from?.isConnected && document.activeElement === document.body) from.focus({ preventScroll: true }) }) }
}

// The sidebar, settings and conversion card can act after the terminal has unmounted.
// Keep the last runtime report per session for the lifetime of this signed-in app.
function createWarnings() {
  const withheld = reactive(new Set())
  const dialog = ref(null)
  function confirm(id, action) {
    return !withheld.has(id) || keepingFocus(() => dialog.value?.ask(action))
  }
  const saveBefore = (action, request) => keepingFocus(async () => {
    let version
    while (true) {
      try { return await (version ? request(version) : request()) }
      catch (error) {
        if (error.code !== 'save_confirmation_required' || !error.version) throw error
        const when = saveTime(error.saved)
        const detail = when && error.reason
          ? `${error.reason} Last confirmed save: ${when}. Work after that ${error.legacy ? 'may' : 'will probably'} be lost.` : error.message
        if (!await dialog.value?.ask(action, detail)) return null
        version = error.version
      }
    }
  })
  return { withheld, dialog, confirm, saveBefore }
}

export function provideProgressWarnings() {
  const warnings = createWarnings()
  provide(key, warnings)
  return warnings
}

export function useProgressWarnings() {
  return inject(key, createWarnings, true)
}
