import { createAttachmentQueue } from './attachments.js'

// Keep unsent text across keyed session view remounts. Memory only: a reload or
// sign-out clears drafts.
export const workspaceDrafts = new Map()
export const chatDrafts = new Map()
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
export const workspaceQueues = new Map()
// Messages the composer sent that the agent's CLI has not taken yet, per session (#153).
export const workspaceSent = new Map()
