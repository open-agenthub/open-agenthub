import { shallowReactive } from 'vue'
import { createAttachmentQueue } from './attachments.js'

// What a person wrote and has not sent yet, kept across keyed session view remounts. Memory only: a
// reload or sign-out clears it. The composers read and write these maps directly instead of copying
// them on mount and unmount: a send that ends while its composer is away changes the same text the
// next composer shows, so a delivered message cannot come back as a draft.
export const workspaceDrafts = shallowReactive(new Map())
export const chatDrafts = shallowReactive(new Map())
// The files of an unsent message, per session, uploads in progress included (#857). They used to go
// when the person looked at another session: the text was still there, the pasted pictures were not.
export const draftAttachments = new Map()

/** The session's attachment queue for the composer on screen. `leave` keeps it for the next one. */
export function openDraftAttachments(sessionId, api, onChange) {
  const queue = draftAttachments.get(sessionId) || createAttachmentQueue({ sessionId, api })
  draftAttachments.set(sessionId, queue)
  const stop = queue.listen(onChange)
  return { queue, leave() { stop(); if (!queue.items.length && draftAttachments.get(sessionId) === queue) draftAttachments.delete(sessionId) } }
}
// Messages written while the session was still starting, per session, in the order they were
// queued; WorkspaceComposer sends them once the agent is connected (#115).
export const workspaceQueues = shallowReactive(new Map())
// Messages the composer sent that the agent's CLI has not taken yet, per session (#153).
export const workspaceSent = new Map()
// The one message on its way to each session's agent, and why the last one did not get there. Per
// session rather than per composer: a composer opened meanwhile must not send the same text again.
export const sending = shallowReactive(new Map())
export const sendErrors = shallowReactive(new Map())
// Sessions whose queue waits for the person, with the reason: { error }. A queued message failed and may
// have reached the agent; sending the next ones regardless would change their order and hide the reason.
export const heldQueues = shallowReactive(new Map())

export function setText(drafts, sessionId, value) {
  if (value) drafts.set(sessionId, value)
  else drafts.delete(sessionId)
}

/** Adds spoken words to what is there: never replaces what the person wrote or quoted. */
export function addToDraft(drafts, sessionId, words) {
  const text = drafts.get(sessionId) || ''
  drafts.set(sessionId, text + (/\S$/.test(text) ? ' ' : '') + words)
}

/** Marks `message` as on its way: { text, keys } with the attachment keys it carries. */
export function beginSend(sessionId, message) {
  sending.set(sessionId, message)
  return message
}

/** Ends it, once. False when it is no longer the session's message, so the caller changes nothing. */
export function endSend(sessionId, message, error = '') {
  if (sending.get(sessionId) !== message) return false
  sending.delete(sessionId)
  if (error) sendErrors.set(sessionId, error)
  return true
}

/** Takes a delivered message out of the draft. Text changed since then is a new message and stays. */
export function clearSent(drafts, sessionId, { text, keys = [] }) {
  if (drafts.get(sessionId) === text) drafts.delete(sessionId)
  const queue = draftAttachments.get(sessionId)
  keys.forEach(key => queue?.release(key))
}

/** Replaces the session's queue. Without anything left to hold back, a held queue's reason is a plain error. */
export function setQueue(sessionId, items) {
  if (items.length) return void workspaceQueues.set(sessionId, items)
  workspaceQueues.delete(sessionId)
  releaseQueue(sessionId)
}

/** A send failed: the reason, and what is still queued is held back until releaseQueue. */
export function failSend(sessionId, error) {
  if (workspaceQueues.get(sessionId)?.length) heldQueues.set(sessionId, { error })
  else sendErrors.set(sessionId, error)
}

/** Lets the queue go on. The reason stays, as long as the message it is about is still a draft. */
export function releaseQueue(sessionId) {
  const held = heldQueues.get(sessionId)
  if (!held) return
  heldQueues.delete(sessionId)
  sendErrors.set(sessionId, held.error)
}

const kept = [workspaceDrafts, chatDrafts, draftAttachments, workspaceQueues, workspaceSent, sending, sendErrors, heldQueues]
let absent = new Set()
/** Called with every list of sessions; drops what is kept for deleted ones, their uploads included.
    Only when two lists in a row are without the session: one that was asked for before a session was
    created can arrive after it. */
export function forgetGoneSessions(ids) {
  const listed = new Set(ids)
  const gone = new Set(kept.flatMap(map => [...map.keys()]).filter(id => !listed.has(id)))
  for (const id of gone) {
    if (!absent.has(id)) continue
    void draftAttachments.get(id)?.cancelAll()
    for (const map of kept) map.delete(id)
  }
  absent = gone
}
