// The server's own sentence from an { error } body, for messages a person has to act on
// (e.g. "This would leave no admin"). api.js already does this for every answer of the hub; what is
// left here is an Error whose text is still "status body".
export function errorText(e) {
  const raw = String(e?.message ?? e)
  const match = /^\d{3} (.*)$/s.exec(raw)
  try { return JSON.parse(match[1]).error || raw } catch { return raw }
}

const MAX_ERROR_LENGTH = 300

export const UNREACHABLE = 'The server cannot be reached. Check your connection and try again.'
export const SIGN_IN_EXPIRED = 'Your sign-in has expired. Sign in again.'

const BY_STATUS = {
  401: () => SIGN_IN_EXPIRED,
  403: s => `You are not allowed to do this (HTTP ${s}).`,
  404: s => `This was not found. It may have been deleted (HTTP ${s}).`,
  413: s => `This is too large for the server (HTTP ${s}).`,
  429: s => `Too many requests. Wait a moment and try again (HTTP ${s}).`
}
const REASON_PHRASE = /^(bad request|unauthorized|forbidden|not found|method not allowed|conflict|payload too large|content too large|too many requests|internal server error|bad gateway|service unavailable|gateway time-?out)\.?$/i

// A URL's query and fragment can carry a signature or a token: a proxy names the address it could not
// reach. The full stop of the sentence stays.
const URL_REST = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s?#"'<>]*)[?#][^\s"'<>]*?(?=[.,;:!)\]]*(?:[\s"'<>]|$))/gi

// Something written for a person, or ''. Left out: anything with HTML in it, nested JSON, a bare status phrase, a
// code such as "file_access_denied" (it stays on the error for the caller), and a stack trace.
function sentence(value) {
  const text = typeof value === 'string' ? value.trim().replace(URL_REST, '$1') : ''
  if (!text || /^[<{[]/.test(text) || /<[a-z!/][^>]*>/i.test(text) || REASON_PHRASE.test(text)) return ''
  if (/^[a-z0-9]+(_[a-z0-9]+)+$/.test(text)) return ''
  if (/\n\s*at \S/.test(text) || /^[\w`]+(\.[\w`]+)+(Exception|Error)\b/.test(text)) return ''
  return text.length > MAX_ERROR_LENGTH ? text.slice(0, MAX_ERROR_LENGTH - 1) + '…' : text
}

/**
 * What a person reads when a request fails: the hub's own sentence where it sent one, otherwise what the
 * status means, with the number for a bug report. A proxy in front of a restarting hub answers with a
 * whole HTML page, and that, or `400 {"error":"…"}`, used to be printed on the page (#603, #906).
 */
export function failureText(status, text, waiting = 'Try again in a moment.') {
  let body
  try { body = JSON.parse(text) } catch { /* not JSON */ }
  const own = typeof body === 'string' ? body : body?.error
  const said = sentence(own)
    // Problem Details, and what ASP.NET answers when a field does not validate. Above 499 their text
    // describes the inside of the hub, not something a person can act on.
    || (status < 500 && (sentence(Object.values(body?.errors || {}).flat()[0]) || sentence(body?.detail)))
    // Plain text is the hub's below 500; above it, a proxy's ("upstream connect error …").
    || (status < 500 && body === undefined && sentence(text))
  if (said) return said
  if ([502, 503, 504].includes(status)) return `The server is not responding right now (HTTP ${status}). ${waiting}`
  return BY_STATUS[status]?.(status) || `The request failed (HTTP ${status}).`
}

// A sentence for a toast (#603), also for an Error that did not come through api.js.
export function readableError(e) {
  const raw = String(e?.message ?? e ?? '')
  if (e?.name === 'TypeError' || /^(Failed to fetch|NetworkError|Load failed)/i.test(raw)) {
    return 'The server cannot be reached. Check your connection; the page keeps trying.'
  }
  const match = /^(\d{3}) ?(.*)$/s.exec(raw)
  if (match) return failureText(Number(match[1]), match[2], 'The page keeps trying.')
  return sentence(raw) || (e?.status ? failureText(e.status, '') : 'Something went wrong.')
}
