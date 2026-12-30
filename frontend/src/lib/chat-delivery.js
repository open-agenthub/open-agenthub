import { chatDrafts, clearSent, endSend } from './session-drafts.js'

export const DELIVERY_LOST = 'Connection lost before delivery was confirmed. Check the conversation before retrying.'
const DELIVERY_FAILED = 'Message could not be delivered. Your draft and attachments are still here.'
// Handing files to the agent takes a while, but a socket nobody looks at must not stay open for good.
const FOLLOW_MS = 120000

/** Ends the session's message when `data` answers it. The answer comes on the socket it was sent on only. */
export function takeDelivery(data, sessionId, message) {
  for (const line of String(data).split('\n')) {
    let event
    try { event = JSON.parse(line) } catch { continue }
    if (event?.type !== 'agenthub' || event.clientTurnId !== message.id) continue
    if (event.subtype === 'chat_delivered') {
      if (endSend(sessionId, message)) clearSent(chatDrafts, sessionId, message)
      return true
    }
    if (event.subtype === 'error') {
      endSend(sessionId, message, DELIVERY_FAILED)
      return true
    }
  }
  return false
}

/** Keeps a socket whose view is gone until the message sent on it is answered. Closed with the view,
    a delivered message stayed in the draft with its pictures and could be sent a second time. */
export function followDelivery(socket, sessionId, message) {
  const stop = () => {
    clearTimeout(timer)
    socket.onmessage = socket.onclose = null
    socket.close()
  }
  const lost = () => { endSend(sessionId, message, DELIVERY_LOST); stop() }
  const timer = setTimeout(lost, FOLLOW_MS)
  socket.onopen = socket.onerror = null
  socket.onclose = lost
  socket.onmessage = event => { if (typeof event.data === 'string' && takeDelivery(event.data, sessionId, message)) stop() }
}
