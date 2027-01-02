// A connected provider that refused to renew its stored sign-in (revoked, or the app removed) gives
// the session no token for that host any more, and git then fails with an authentication error
// that names nothing (#289, docs/git-credentials.md). The session's ⚠ problems indicator lists each
// refused provider the session's repositories use and offers the sign-in; the hub hands the new
// token to the running session without a restart.
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { api } from '../api.js'

export async function connectGitProvider(provider, dialog) {
  async function connect() {
    const { url } = await api.gitConnectUrl(provider.id)
    location.href = url
  }
  if (provider.type !== 'forgejo') return connect()
  return dialog.open({ title: `Connect to ${provider.displayName}?`, action: 'Connect', run: connect,
    message: `Forgejo OAuth gives AgentHub unrestricted access to your account on ${provider.displayName}. ` +
      'For narrower access, use a scoped personal access token or a dedicated account.' })
}

// A refusal can happen while the session runs; once a minute is far below the renewal cadence.
export const GIT_SIGN_IN_RECHECK_MS = 60_000

/**
 * @param {() => object} getSession the session whose repositories count
 * @param {() => boolean} enabled only someone who manages the session can sign in for it
 */
export function useRefusedGitProviders(getSession, enabled, dialog) {
  const providers = ref([])
  const error = ref('')
  let timer = null
  const used = computed(() => new Set((getSession()?.repos || []).map(r => r.providerId).filter(Boolean)))
  const refused = computed(() => enabled() ? providers.value.filter(p => p.needsSignIn && used.value.has(p.id)) : [])

  async function load() {
    if (!enabled() || !used.value.size) { providers.value = []; return }
    try { providers.value = await api.gitProviders() } catch { /* the entry stays as it was */ }
  }
  async function signIn(provider) {
    error.value = ''
    try {
      await connectGitProvider(provider, dialog.value)
    } catch (e) { error.value = String(e.message || e) }
  }
  onMounted(() => { load(); timer = setInterval(load, GIT_SIGN_IN_RECHECK_MS) })
  onBeforeUnmount(() => clearInterval(timer))
  watch(() => [getSession()?.id, enabled()], load)
  return { refused, error, signIn, load }
}
