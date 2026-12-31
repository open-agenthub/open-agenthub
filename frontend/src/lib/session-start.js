// One start of a session, however often it is sent (docs/session-creation.md).

// getRandomValues also works on local HTTP origins; randomUUID requires HTTPS.
export function creationKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = bytes[6] & 0x0f | 0x40
  bytes[8] = bytes[8] & 0x3f | 0x80
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')
}

// No answer of the hub: the connection broke (fetch's TypeError), or a proxy answered in its place.
const lost = e => e?.name === 'TypeError' || [502, 503, 504].includes(e?.status)
// The hub stores the session before it starts the pod, so one that arrived is found soon.
const PAUSES = [1000, 2000, 4000, 8000]
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Creates the session, and when the answer is lost asks the hub for it. Asking rather than sending again: a hub
 * from before the key would start a second session. `unanswered` on the error means nobody knows, so the key has
 * to be kept for the next try.
 */
export async function startSession(api, request, { key, sending, onLost }) {
  let failure
  try { return await api.createSession(request, { key, sending }) }
  catch (e) { if (!lost(e)) throw e; failure = e }
  onLost?.()
  for (const ms of PAUSES) {
    await pause(ms)
    try { return await api.createdSession(key) }
    catch (e) { if (e?.status !== 404 && !lost(e)) throw e }
  }
  failure.unanswered = true
  throw failure
}
