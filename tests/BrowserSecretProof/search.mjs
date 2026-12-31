// Looks for a value in everything a session leaves behind, also in the forms a file may keep it in: escaped,
// URL-encoded, base64 at any offset, UTF-16, and inside gzip and tar.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

export function needles(value) {
  const list = new Map([['plain', value], ['json', JSON.stringify(value).slice(1, -1)], ['url', encodeURIComponent(value)], ['form', encodeURIComponent(value).replaceAll('%20', '+')]]
    .map(([form, text]) => [form, Buffer.from(text)]))
  list.set('utf16', Buffer.from(value, 'utf16le'))
  // Whatever stands before it, base64 of the inner bytes is one of three texts.
  for (const skip of [0, 1, 2]) {
    const bytes = Buffer.from(value).subarray(skip), whole = bytes.subarray(0, bytes.length - bytes.length % 3)
    list.set(`base64+${skip}`, Buffer.from(whole.toString('base64')))
  }
  return list
}

export function findIn(buffer, value) {
  const found = new Set(), queue = [buffer]
  while (queue.length) {
    const current = queue.pop()
    for (const [form, needle] of needles(value)) if (current.includes(needle)) found.add(form)
    if (current[0] === 0x1f && current[1] === 0x8b) try { queue.push(zlib.gunzipSync(current, { finishFlush: zlib.constants.Z_SYNC_FLUSH })) } catch { throw new Error('An archive could not be read, so it was not searched.') }
  }
  return [...found]
}

export function findInFiles(root, value) {
  const hits = []
  let files = 0
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(file)
      else if (entry.isFile()) { files++; const forms = findIn(fs.readFileSync(file), value); if (forms.length) hits.push(`${path.relative(root, file)} (${forms.join(', ')})`) }
    }
  }
  if (fs.statSync(root).isFile()) { files = 1; const forms = findIn(fs.readFileSync(root), value); if (forms.length) hits.push(`${path.basename(root)} (${forms.join(', ')})`) } else walk(root)
  return { files, hits }
}

/** Downloads every object of the bucket whose key contains `part`. */
export async function download({ endpoint, bucket, key, secret, region = 'local' }, part, dir) {
  const sha = text => crypto.createHash('sha256').update(text).digest('hex')
  const hmac = (k, text) => crypto.createHmac('sha256', k).update(text).digest()
  async function get(resource, query = '') {
    const date = new Date().toISOString().replace(/[-:]|\.\d+/g, ''), day = date.slice(0, 8), host = new URL(endpoint).host
    const headers = `host:${host}\nx-amz-content-sha256:${sha('')}\nx-amz-date:${date}\n`, signed = 'host;x-amz-content-sha256;x-amz-date'
    const scope = `${day}/${region}/s3/aws4_request`
    const text = `AWS4-HMAC-SHA256\n${date}\n${scope}\n${sha(`GET\n${resource}\n${query}\n${headers}\n${signed}\n${sha('')}`)}`
    const signing = ['s3', 'aws4_request'].reduce(hmac, hmac(hmac(`AWS4${secret}`, day), region))
    const response = await fetch(`${endpoint}${resource}${query && `?${query}`}`, { headers: { 'x-amz-date': date, 'x-amz-content-sha256': sha(''),
      authorization: `AWS4-HMAC-SHA256 Credential=${key}/${scope}, SignedHeaders=${signed}, Signature=${hmac(signing, text).toString('hex')}` } })
    if (!response.ok) throw new Error(`Object storage answered ${response.status}`)
    return Buffer.from(await response.arrayBuffer())
  }
  const list = (await get(`/${bucket}`, 'list-type=2')).toString()
  const keys = [...list.matchAll(/<Key>([^<]+)<\/Key>/g)].map(match => match[1]).filter(name => name.includes(part))
  for (const name of keys) {
    const file = path.join(dir, name.replaceAll('/', '__'))
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(file, await get(`/${bucket}/${name.split('/').map(encodeURIComponent).join('/')}`))
  }
  return keys
}
