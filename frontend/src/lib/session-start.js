// One start of a session, however often it is sent (docs/session-creation.md).
import { auth } from '../auth.js'
import { UNREACHABLE } from './errors.js'

// getRandomValues also works on local HTTP origins; randomUUID requires HTTPS.
export function creationKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = bytes[6] & 0x0f | 0x40
  bytes[8] = bytes[8] & 0x3f | 0x80
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')
}

// ---- Starts without a definite answer. Written before the request leaves: after a reload the page would
// otherwise not know that there was one, and the same task would start twice. sessionStorage, because a start
// belongs to its tab; per person, because the next one to sign in there must neither see nor use it. Only the
// key, the time and the kind: the task itself can be private and is not needed to ask.

const PENDING = 'agenthub.starts.'
// As long as the hub remembers a key (PostgresSessionStore). An older one says nothing any more.
export const KEPT_MS = 7 * 24 * 60 * 60 * 1000
const place = () => PENDING + encodeURIComponent(auth.user ?? '')

function pending() {
  try {
    const list = JSON.parse(sessionStorage.getItem(place()))
    return Array.isArray(list) ? list.filter(s => /^[0-9a-f-]{36}$/.test(s?.key) && Date.now() - s.at < KEPT_MS) : []
  } catch { return [] }
}
function keep(list) {
  try {
    if (list.length) sessionStorage.setItem(place(), JSON.stringify(list))
    else sessionStorage.removeItem(place())
  } catch { /* Without storage only a reload loses the key. */ }
}
const remember = (key, routine) => keep([...pending().filter(s => s.key !== key), { key, at: Date.now(), routine }])
const forget = key => { keep(pending().filter(s => s.key !== key)); held.delete(key) }

// Keys a form holds for its next press, and keys whose request is under way in this page.
const held = new Set(), flying = new Set()
// Keys that are being asked for: "visible" can come while the load still asks.
const asking = new Set()
const taken = key => held.has(key) || flying.has(key)

/**
 * The key for the next start: the one of an earlier start without an answer, if nobody holds it. Should that start
 * have arrived after all, the hub then answers with its session or says that the task is another one.
 */
export function takeKey() {
  const key = pending().filter(s => !taken(s.key)).at(-1)?.key ?? creationKey()
  held.add(key)
  return key
}
/** The form is gone. What is still open stays stored. */
export const leaveKey = key => held.delete(key)

// ---- Asking

// Of the hub itself, about this request. Everything else leaves open whether there is a session: no answer, half
// an answer, an error of the hub or of a proxy, a login that ended, a proxy's limit.
const definite = e => e?.status >= 400 && e.status < 500 && ![401, 408, 429].includes(e.status)
// A page of a proxy can be a 200 as well.
function sessionOf(answer) {
  if (typeof answer?.id !== 'string' || !answer.id) throw new Error('No session in the answer.')
  return answer
}
// The hub stores the session before it starts the pod, so one that arrived is found soon.
const PAUSES = [1000, 2000, 4000, 8000]
// A routine the cluster has not confirmed is there already; asking alone would leave it without its schedule.
const ask = async (api, key) => {
  try { return sessionOf(await api.createdSession(key)) }
  catch (e) {
    if (e?.code !== 'creation_unsettled') throw e
    return sessionOf(await api.completeCreatedSession(key))
  }
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Creates the session, and when the answer is lost asks the hub for it. Asking rather than sending again: a hub
 * from before the key would start a second session. On the error, `settled` means that the key is used up;
 * without it the key has to be kept for the next try. `unanswered`: nobody knows whether there is a session.
 */
export async function startSession(api, request, { key, routine = false, files, sending, onLost }) {
  let failure, left = false
  const settle = result => { forget(key); return result }
  flying.add(key)
  try {
    try {
      return settle(sessionOf(await api.createSession(request, { key, ...(files?.length ? { files } : {}), sending: () => {
        if (sending && !sending()) return false
        remember(key, routine)
        return left = true
      } })))
    } catch (e) {
      if (e?.name === 'AbortError' && !left) throw e
      if (definite(e)) throw settle(Object.assign(e, { settled: true }))
      // Turned away before the hub looked at it, which asking would be too.
      if (e?.status === 401 || e?.status === 429) throw e
      failure = e?.status || e?.message === UNREACHABLE ? e : new Error('The server’s answer did not arrive completely.', { cause: e })
    }
    onLost?.()
    for (const ms of PAUSES) {
      await pause(ms)
      try { return settle(await ask(api, key)) }
      catch (e) {
        if (e?.status === 410) throw settle(Object.assign(e, { settled: true }))
        if (e?.status === 401) break
        // More than the lost answer said: the routine is stored, and why it has no schedule yet.
        if (e?.code === 'creation_unsettled') failure = e
      }
    }
    throw Object.assign(failure, { unanswered: true })
  } finally { flying.delete(key) }
}

/**
 * After a reload, and when the page is looked at again: asks what became of the starts that were still open, and
 * calls `tell` once for each with { outcome: 'started', session } | 'deleted' | 'unknown', and `routine`. There is no "nothing was started": a proxy can
 * hold the request for longer than anybody asks. So an unknown start stays open and is asked for again. A form that
 * takes the key meanwhile finds out by itself.
 */
export function recoverStarts(api, tell) {
  return Promise.all(pending().filter(s => !asking.has(s.key) && !taken(s.key)).map(async ({ key, routine }) => {
    asking.add(key)
    try { await recover(api, tell, key, routine) } finally { asking.delete(key) }
  }))
}

async function recover(api, tell, key, routine) {
  let last
  // Also once that form has got its answer, which removes the key.
  const elsewhere = () => taken(key) || !pending().some(s => s.key === key)
  for (const ms of [0, ...PAUSES]) {
    if (ms) await pause(ms)
    if (elsewhere()) return
    try {
      const session = await ask(api, key)
      if (elsewhere()) return
      forget(key)
      return tell({ outcome: 'started', session, routine })
    } catch (e) { last = e }
    if (elsewhere() || last?.status === 401) return
    if (last?.status === 410) { forget(key); return tell({ outcome: 'deleted', routine }) }
  }
  return tell({ outcome: 'unknown', routine })
}
