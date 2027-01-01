// Keep the bytes out of sessionStorage. The creation key already identifies the
// request across a lost response, including a reload before we know the session id.
const memory = new Map()
const day = 86400000
const prefix = owner => JSON.stringify(owner) + ':'
const slots = owner => IDBKeyRange.bound(prefix(owner), prefix(owner) + '\uffff')
let timer

// A different tab can sign out while this one waits for IndexedDB to open.
const logoutKey = owner => 'agenthub-start-logout:' + prefix(owner)
function generation(owner) {
  try { return localStorage.getItem(logoutKey(owner)) }
  catch { return null }
}
function forgetMemory(scope) {
  for (const id of memory.keys()) if (id.startsWith(scope)) memory.delete(id)
  updateWarning()
}
if (typeof window !== 'undefined') window.addEventListener('storage', event => {
  if (event.key?.startsWith('agenthub-start-logout:')) forgetMemory(event.key.slice('agenthub-start-logout:'.length))
})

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
  if (!state?.released && !state?.started) return false
  await discardStart(owner, key)
  return true
}

function transact(action) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('agenthub-start-files', 1)
    open.onupgradeneeded = () => {
      const store = open.result.createObjectStore('starts')
      store.createIndex('expires', 'expires')
    }
    let blocked = false
    open.onerror = open.onblocked = () => {
      blocked = true
      reject(new Error('Cannot store files here.'))
    }
    open.onsuccess = () => {
      const db = open.result
      if (blocked) return db.close()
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
  const prior = memory.get(id)
  if (prior?.expires > Date.now()) return { saved: false, existing: true }
  const stamp = generation(owner)
  const row = { files, unsaved: true, expires: Date.now() + day }
  memory.set(id, row)
  const current = () => memory.get(id) === row && stamp === generation(owner)
  try {
    if (!owner) return { saved: false }
    // add is a single conditional write. A separate lookup would let a
    // concurrent sign-out delete the range before the late insert.
    await transact(store => current() && store.add({ ...row, unsaved: false }, id))
    if (!current()) return { cancelled: true }
    memory.delete(id)
    return { saved: true }
  } catch (error) {
    if (!current()) return { cancelled: true }
    if (error?.name === 'ConstraintError') {
      memory.delete(id)
      return { existing: true, saved: true }
    }
    return { saved: false }
  } finally {
    if (memory.get(id) === row && !current()) memory.delete(id)
    updateWarning()
    void collectStarts()
  }
}

// A failed invalidation can leave the old IndexedDB row intact. Mark the
// random creation key and slot separately before touching the database.
// No names or bytes go into the marker. In a tab that cannot write either
// storage area the in-memory marker still survives a list refresh.
const blocked = new Set()
const marker = (key, index) => 'agenthub-reselect:' + key + ':' + index

function blockSlot(name) {
  blocked.add(name)
  try { localStorage.setItem(name, '1') }
  catch {
    try { sessionStorage.setItem(name, '1') } catch { /* Memory only. */ }
  }
}

function clearBlock(name) {
  blocked.delete(name)
  try { localStorage.removeItem(name) } catch { /* Storage may be disabled. */ }
  try { sessionStorage.removeItem(name) } catch { /* Storage may be disabled. */ }
}

function needsSelection(name) {
  if (blocked.has(name)) return true
  try { if (localStorage.getItem(name)) return true } catch { /* Check this tab too. */ }
  try { return Boolean(sessionStorage.getItem(name)) } catch { return false }
}

// Retry in any tab must see the selected bytes, even if the PUT never arrived.
// Update an existing row only, so logout or expiry cannot resurrect a draft.
export async function replaceStartFile(owner, key, index, file) {
  const id = prefix(owner) + key
  const local = memory.get(id)
  if (local) {
    local.files[index] = file
    return true
  }
  const name = marker(key, index)
  blockSlot(name)
  // Commit the empty slot separately. If saving the replacement aborts,
  // even a new tab must ask for that file instead of retrying the old bytes.
  await transact(store => {
    const read = store.openCursor(id)
    read.onsuccess = () => {
      const cursor = read.result
      if (!cursor?.value.files[index]) return
      const row = cursor.value
      row.files[index] = null
      cursor.update(row)
    }
  })
  clearBlock(name)
  const saved = await transact(store => {
    const read = store.get(id)
    read.onsuccess = () => {
      if (read.result) {
        read.result.files[index] = file
        store.put(read.result, id)
      }
    }
    return read
  })
  return Boolean(saved)
}

export async function discardStart(owner, key) {
  const id = prefix(owner) + key
  memory.delete(id)
  updateWarning()
  await transact(store => store.delete(id)).catch(() => {})
}

export async function clearStarts(owner) {
  forgetMemory(prefix(owner))
  try { localStorage.setItem(logoutKey(owner), crypto.randomUUID()) } catch { /* Memory-only tabs use the row identity. */ }
  await transact(store => store.delete(slots(owner))).catch(() => {})
}

export async function findStart(owner, sessionId, api, pending) {
  const ids = new Set([...memory.keys()].filter(id => id.startsWith(prefix(owner))))
  if (owner) for (const id of await transact(store => store.getAllKeys(slots(owner))).catch(() => [])) ids.add(id)
  for (const id of ids) {
    const key = id.slice(prefix(owner).length)
    const session = await api.createdSession(key).catch(async error => {
      if (error.status === 410) await discardStart(owner, key)
      return null
    })
    if (!session) continue
    if (!session.waitingForFiles) {
      if (await checkDelivery(owner, key, session.id, api)) continue
      pending?.(session.id, key)
    }
    if (session.id !== sessionId) continue
    const row = memory.get(id) || await transact(store => store.get(id)).catch(() => null)
    if (row?.expires > Date.now()) {
      const files = row.files.map((file, index) => needsSelection(marker(key, index)) ? null : file)
      return { key, files, unsaved: row.unsaved }
    }
  }
}
