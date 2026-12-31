// How an attempt to listen ended and whether the next place may be asked (docs/voice-input.md). Dictation
// and conversation mode both ask here: judged twice, one of them took a refusal for a broken service and
// opened the microphone for another one.

// Speech recognition reports events ('not-allowed'), or throws like getUserMedia ('NotAllowedError').
const REFUSED = ['not-allowed', 'NotAllowedError', 'PermissionDeniedError', 'SecurityError']
const NO_DEVICE = ['audio-capture', 'NotFoundError', 'DevicesNotFoundError', 'NotReadableError', 'TrackStartError', 'OverconstrainedError', 'AbortError']
const SILENT = ['no-speech', 'aborted']

/**
 * @param error    an event's `error`, a thrown error, or nothing
 * @param started  whether recognition ever said that it runs
 * @param heard    words so far
 * @returns {{ kind: string, moves: boolean }} kind:
 *   refused      the person or the page's policy said no. Never moves: the next place would ask for the same
 *   no-device    no microphone to be had, there neither
 *   silence      nothing was said
 *   no-answer    nothing happened for long; perhaps the question for permission is still open. Not a yes
 *   no-service   it ended without ever starting: the interface is there, the service is not
 *   failed       the service said that it does not work
 *   heard        words, and a proper end
 *   cut          words, and then an error: `moves` says whether later words go elsewhere
 */
export function judge({ error = null, started = false, heard = '', timedOut = false } = {}) {
  const name = typeof error === 'string' ? error : error?.name || (error ? 'Error' : '')
  const kind = timedOut ? 'no-answer' : REFUSED.includes(name) ? 'refused' : NO_DEVICE.includes(name) ? 'no-device' : SILENT.includes(name) ? 'silence'
    : name ? 'failed' : heard ? 'heard' : started ? 'silence' : 'no-service'
  const moves = kind === 'failed' || kind === 'no-service'
  return { kind: heard && name ? 'cut' : kind, moves }
}
