// Keep the bytes out of sessionStorage. The creation key already identifies the
// request across a lost response, including a reload before we know the session id.
const memory = new Map()
const day = 86400000
const prefix = owner => JSON.stringify(owner) + ':'
const slots = owner => IDBKeyRange.bound(prefix(owner), prefix(owner) + '\uffff')
let timer

function warnOnClose(event) {
  event.preventDefault()
  event.returnValue = true
}

// Only the tab holding the unsaved bytes can warn before it closes.
function updateWarning() {
  if ([...memory.values()].some(row => row.unsaved)) window.addEventListener('beforeunload', warnOnClose)
  else window.removeEventListener('beforeunload', warnOnClose)
}

export async function checkDelivery(owner, key, sessionId, api) {
  // A list may be filtered or served by a replica that predates file starts.
  const state = await api.startFiles(sessionId).catch(() => null)
  if (state?.released || state?.started) await discardStart(owner, key)
}

function transact(action) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('agenthub-start-files', 1)
    open.onupgradeneeded = () => {
      const store = open.result.createObjectStore('starts')
      store.createIndex('expires', 'expires')
    }
    open.onerror = open.onblocked = () => reject(new Error('Cannot store files here.'))
    open.onsuccess = () => {
      const db = open.result
      try {
        const tx = db.transaction('starts', 'readwrite')
        const request = action(tx.objectStore('starts'))
        tx.oncomplete = () => resolve(request?.result)
        tx.onabort = () => reject(tx.error)
      } catch (error) { reject(error) }
      finally { db.close() }
    }
  })
}

export async function collectStarts() {
  clearTimeout(timer)
  const now = Date.now()
  let next = Infinity
  for (const [id, row] of memory) {
    if (row.expires <= now) memory.delete(id)
    else next = Math.min(next, row.expires)
  }
  await transact(store => {
    // A key cursor never loads the contents of another account's files.
    store.index('expires').openKeyCursor().onsuccess = ({ target }) => {
      const cursor = target.result
      if (!cursor) return
      if (cursor.key > now) { next = Math.min(next, cursor.key); return }
      store.delete(cursor.primaryKey)
      cursor.continue()
    }
  }).catch(() => {})
  updateWarning()
  if (Number.isFinite(next)) timer = setTimeout(collectStarts, Math.max(1, next - Date.now()))
}

export async function keepStart(owner, key, files) {
  const id = prefix(owner) + key
  // A retry can reuse a key after a lost response. Never replace the original
  // bytes under that key just because a second file has the same name and size.
  const prior = memory.get(id) || (owner && await transact(store => store.get(id)).catch(() => null))
  if (prior?.expires > Date.now()) return { saved: !prior.unsaved, existing: true }
  const row = { files, unsaved: true, expires: Date.now() + day }
  memory.set(id, row)
  try {
    if (!owner) return { saved: false }
    await transact(store => store.add({ ...row, unsaved: false }, id))
    row.unsaved = false
    return { saved: true }
  } catch (error) {
    if (error?.name === 'ConstraintError') {
      memory.delete(id)
      return { existing: true, saved: true }
    }
    return { saved: false }
  }
  finally { updateWarning(); void collectStarts() }
}

export async function discardStart(owner, key) {
  const id = prefix(owner) + key
  memory.delete(id)
  updateWarning()
  await transact(store => store.delete(id)).catch(() => {})
}

export async function clearStarts(owner) {
  for (const id of memory.keys()) if (id.startsWith(prefix(owner))) memory.delete(id)
  updateWarning()
  await transact(store => store.delete(slots(owner))).catch(() => {})
}

export async function findStart(owner, sessionId, api) {
  const ids = new Set([...memory.keys()].filter(id => id.startsWith(prefix(owner))))
  if (owner) for (const id of await transact(store => store.getAllKeys(slots(owner))).catch(() => [])) ids.add(id)
  for (const id of ids) {
    const key = id.slice(prefix(owner).length)
    const session = await api.createdSession(key).catch(async error => {
      if (error.status === 410) await discardStart(owner, key)
      return null
    })
    if (!session) continue
    if (!session.waitingForFiles) { await checkDelivery(owner, key, session.id, api); continue }
    if (session.id !== sessionId) continue
    const row = memory.get(id) || await transact(store => store.get(id)).catch(() => null)
    if (row?.expires > Date.now()) return { key, files: row.files, unsaved: row.unsaved }
  }
}
