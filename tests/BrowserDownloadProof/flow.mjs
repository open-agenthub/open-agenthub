import assert from 'node:assert/strict'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { mkdtemp, cp, symlink, rm, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { BrowserSupervisor } from '../../browser-runtime/supervisor.mjs'
import { launchBrowser } from '../../browser-runtime/test/launch-browser.mjs'
const require = createRequire(resolve('agent-runtime/session-agent/package.json'))
const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js')
const root = await mkdtemp(join(tmpdir(), 'invoice-'))
const cleanup = [() => rm(root, { force: true, recursive: true })]
try {
  const hub = spawn('dotnet', ['tests/BrowserDownloadProof/bin/Debug/net10.0/BrowserDownloadProof.dll'],
    { stdio: ['pipe', 'pipe', 'inherit'] })
  cleanup.push(async () => {
    if (hub.exitCode !== null) return
    hub.stdin.end('\n')
    await once(hub, 'exit')
  })
  const api = await Promise.race([
    once(hub.stdout, 'data').then(([data]) => data.toString().trim()),
    once(hub, 'exit').then(() => { throw new Error('Hub stopped') })
  ])
  assert.match(api, /^http:\/\/127\.0\.0\.1:\d+$/)
  const portal = createServer((req, res) => {
    if (req.url === '/') {
      res.setHeader('content-type', 'text/html')
      res.write(`<button onclick="picker.click()">Choose</button><input id="picker" hidden multiple type="file">
        <a download="invoice.pdf" href="data:application/pdf,%25PDF-1.6%0AData%0A%25%25EOF">Data</a>
        <a download="invoice.pdf" id="object">Blob</a>
        <script>document.getElementById('object').href=URL.createObjectURL(
          new Blob(['%PDF-1.6\\nBlob\\n%%EOF'],{type:'application/pdf'}))</script>`)
      res.end('<a target="_blank" href="/first">Invoice</a><form method="post" action="/slow"><button>Build</button></form><a href="/export">Large</a><a href="/short">Short</a><form method="post" action="/cut"><button>Cut</button></form>')
    } else if (req.url === '/first' || req.url === '/slow') {
      setTimeout(() => {
        res.setHeader('content-type', 'application/pdf')
        res.setHeader('content-disposition', 'inline; filename="invoice.pdf"')
        res.write('%PDF-1.6\n')
        res.end(req.method + '\n%%EOF')
      }, req.url === '/slow' ? 11000 : 0)
    } else if (['/short', '/cut'].includes(req.url)) {
      res.setHeader('content-type', 'application/pdf')
      if (req.url === '/short') res.setHeader('content-length', 80)
      res.write('%PDF-1.6\n')
      setTimeout(() => res.destroy(), 150)
    } else if (req.url === '/export') {
      res.setHeader('content-disposition', 'attachment; filename="invoice.zip"')
      res.end(Buffer.alloc(1025))
    } else res.writeHead(404).end()
  })
  portal.listen(0, '127.0.0.1')
  await once(portal, 'listening')
  cleanup.push(() => { portal.closeAllConnections(); portal.close() })
  const cdpUrl = await launchBrowser({ diagnostic: console.log }, cleanup)
  const supervisor = new BrowserSupervisor({ cdpUrl, healthPort: 6081, leaseId: 'one', token: 'fixture-browser',
    preparationUrl: api + '/internal/browser-leases/one/state/values', downloadDirectory: root })
  cleanup.push(() => supervisor.shutdown())
  await supervisor.start()
  for (const dir of ['common','files','browser']) await cp('agent-runtime/' + dir, join(root, dir), { recursive: true })
  await symlink(resolve('agent-runtime/session-agent/node_modules'), join(root, 'node_modules'))
  const client = new Client({ name: 'invoice-proof', version: '1' })
  cleanup.push(() => client.close())
  await client.connect(new StdioClientTransport({command: process.execPath, args:[join(root, 'browser/server.mjs')],
    env: { AGENTHUB_CALLBACK_URL: api + '/internal/sessions/demo', AGENTHUB_CALLBACK_TOKEN:'fixture-agent',
      AGENTHUB_WORKDIR: root, AGENTHUB_FILE_ROOT: join(root,'files-root'), AGENTHUB_SESSION_ID: 'demo' }
  }))
  const call = async (name, args = {}) => {
    const reply = await client.callTool({ name, arguments: args })
    const value = JSON.parse(reply.content[0].text)
    assert.ok(!reply.isError, name + ' ' + value.error)
    return value
  }
  let invoice
  const paths = new Set()
  for (const [label, method] of [['Invoice','GET'], ['Build','POST'], ['Blob','Blob'], ['Data','Data']]) {
    await call('browser_navigate', {url:'http://127.0.0.1:' + portal.address().port})
    const { ref } = (await call('browser_snapshot')).elements.find(item => item.name === label)
    const start = Date.now()
    const { transferId } = await call('browser_click', { ref, download:true })
    assert.ok(transferId)
    let result
    do {
      result = await call('browser_download_status', { transferId })
    } while (['armed','receiving','saving'].includes(result.state) && Date.now() - start < 30000)
    assert.equal(result.state, 'complete', JSON.stringify(result))
    assert.equal(result.name, 'invoice.pdf')
    assert.equal(await readFile(result.localPath, 'utf8'), '%PDF-1.6\n' + method + '\n%%EOF')
    invoice = result.fileId
    paths.add(result.localPath)
    console.log(method, 'saved in', Date.now() - start, 'ms')
  }
  for (const label of ['Short', 'Cut']) {
    const { ref } = (await call('browser_snapshot')).elements.find(item => item.name === label)
    const { transferId } = await call('browser_click', { ref, download:true })
    assert.ok(transferId)
    let result
    const start = Date.now()
    do {
      result = await call('browser_download_status', { transferId })
    } while (['armed','receiving','saving'].includes(result.state) && Date.now() - start < 10000)
    assert.equal(result.state, 'failed', JSON.stringify(result))
    assert.ok(!result.fileId && !result.localPath)
    console.log(label, 'ended without a file')
  }
  const { ref } = (await call('browser_snapshot')).elements.find(item => item.name === 'Large')
  const { transferId } = await call('browser_click', { ref, download:true })
  const failed = await call('browser_download_status', { transferId })
  assert.equal(failed.state, 'failed')
  assert.equal(failed.reason, 'file_too_large')
  assert.equal(failed.name, 'invoice.zip')
  assert.equal(failed.limitBytes, 1024)
  assert.ok(!failed.fileId)
  console.log('The configured 1024-byte limit refused 1025 bytes')
  assert.equal(paths.size, 4)
  assert.equal((await call('browser_download_status')).downloads.length, 7)
  const workspace = join(root, 'sample-private.csv')
  const headers = { 'X-Fixture-User': 'alice', 'Content-Type': 'application/json' }
  const cards = api + '/api/browser-uploads'
  const portalPage = supervisor.context.pages().find(tab => tab.url().startsWith('http://127.0.0.1:'))
  for (const expected of ['declined', 'changed', 'missing', 'cancelled', 'uploaded', 'page_changed', 'removed']) {
    await writeFile(workspace, expected === 'missing' ? '' : 'one,two')
    const choose = (await call('browser_snapshot')).elements.find(item => item.name === 'Choose')
    const result = await call('browser_upload', { ref: choose.ref, files: [{ fileId: invoice }, { path: workspace }] })
    assert.equal(result.state, 'pending')
    let card
    for (let attempt = 0; attempt < 50 && !card; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 100))
      const list = await (await fetch(cards + '?sessionId=demo', { headers })).json()
      card = list.find(row => row.state === 'pending')
    }
    assert.equal(result.id, card.id)
    if (expected === 'cancelled') {
      assert.equal((await call('browser_upload_cancel', { id: card.id })).state, 'cancelled')
      continue
    }
    assert.equal(card.label, 'Choose')
    const competing = await call('browser_upload', { ref: choose.ref, files: [{ fileId: invoice }] })
    assert.equal(competing.state, 'busy')
    assert.deepEqual(card.items.map(item => item.name), ['invoice.pdf', '[masked].csv'])
    const decide = who => fetch(cards + '/' + card.id, { method: 'POST',
      headers: { ...headers, 'X-Fixture-User': who }, body: JSON.stringify({ allow: expected !== 'declined' }) })
    assert.equal((await decide('bob')).status, 409)
    if (expected === 'changed') await writeFile(workspace, 'two,one')
    if (expected === 'missing') await rm(workspace)
    if (expected === 'page_changed') await portalPage.reload()
    if (expected === 'removed') await fetch(api + '/fixture/files', { method: 'DELETE' })
    if (expected === 'uploaded' && process.argv.includes('--slow-owner')) {
      const waiting = await call('browser_upload_status', { id: card.id, waitMinutes: 0.01 })
      assert.equal(waiting.state, 'pending')
      await assert.rejects(client.callTool({ name: 'browser_upload_status', arguments: { id: card.id } },
        undefined, { timeout: 1000 }), /timed out/i)
      await new Promise(resolve => setTimeout(resolve, 62000))
    }
    assert.equal((await decide('alice')).status, 204)
    assert.equal((await decide('alice')).status, 409)
    if (expected === 'uploaded' && process.argv.includes('--slow-owner'))
      await new Promise(resolve => setTimeout(resolve, 2500))
    assert.equal(await portalPage.locator('#picker').evaluate(field => field.files.length), 0)
    const status = () => call('browser_upload_status', { id: card.id, waitMinutes: 0.1 })
    const final = ['missing','removed'].includes(expected) ? 'changed' : expected
    assert.equal((await status()).state, final)
    assert.equal((await status()).state, final)
    const received = await portalPage.locator('#picker').evaluate(field =>
      Promise.all(Array.from(field.files, file => file.text())))
    assert.deepEqual(received, expected === 'uploaded' ? ['%PDF-1.6\nData\n%%EOF', 'one,two'] : [])
    if (expected === 'uploaded') assert.deepEqual(await portalPage.locator('#picker').evaluate(field =>
      Array.from(field.files, file => file.type)), ['application/pdf', 'text/csv'])
    console.log(expected, received.length, 'files selected')
  }
  // Intercept the two fixture origins locally so no file leaves this browser.
  const site = 'https://portal.example.com'
  await portalPage.route('**/*', route => route.request().url() === site + '/redirect'
    ? route.fulfill({ contentType: 'text/html', body: '<script>location.replace("https://other.example.com/")</script>' })
    : route.fulfill({ contentType: 'text/html', body: '<input id="picker" type="file">' }))
  const list = async () => (await fetch(cards + '?sessionId=demo&includeSites=true', { headers })).json()
  const request = async url => {
    await portalPage.goto(url)
    await portalPage.locator('#picker').waitFor({ timeout: 3000 })
    const { ref } = (await call('browser_snapshot')).elements[0]
    const { id, state } = await call('browser_upload', { ref, files: [{ path: workspace }] })
    assert.equal(state, 'pending')
    assert.ok(id)
    return id
  }
  const status = async id => (await call('browser_upload_status', { id, waitMinutes: 0 })).state
  const allow = (id, who) => fetch(cards + '/' + id + '/site', {
    method: 'POST', headers: { ...headers, 'X-Fixture-User': who }
  })
  const first = await request(site)
  assert.equal((await allow(first, 'bob')).status, 409)
  assert.equal((await allow(first, 'alice')).status, 204)
  assert.equal(await status(first), 'uploaded')
  const [allowed] = (await list()).sites
  assert.equal(allowed.site, site)
  const next = await request(site + '/another')
  assert.equal(await status(next), 'uploaded')
  assert.equal(await portalPage.locator('#picker').evaluate(field => field.files[0].text()), 'one,two')
  const line = (await list()).uploads.find(row => row.id === next)
  assert.equal(line.byPermission, true)
  assert.equal(line.site, site)
  assert.equal(line.items[0].name, '[masked].csv')
  assert.equal(line.items[0].size, 7)
  const redirect = await request(site)
  await portalPage.goto(site + '/redirect', { waitUntil: 'commit' })
  await portalPage.waitForURL('https://other.example.com/', { timeout: 5000 })
  assert.equal(await status(redirect), 'page_changed')
  assert.equal(await portalPage.locator('#picker').evaluate(field => field.files.length), 0)
  for (const url of [site + ':8443', 'https://other.example.com/']) {
    const id = await request(url)
    assert.equal(await status(id), 'pending')
    await call('browser_upload_cancel', { id })
  }
  const last = await request(site)
  assert.equal((await fetch(cards + '/sites/' + allowed.id, { method: 'DELETE', headers })).status, 204)
  assert.equal(await status(last), 'cancelled')
  assert.equal(await portalPage.locator('#picker').evaluate(field => field.files.length), 0)
  assert.deepEqual((await list()).sites, [])
  console.log('Exact website, automatic upload, receipt, redirect and removal passed')
  assert.ok((await fetch(api + '/fixture/routine', { method:'POST' })).ok)
  const routine = new Client({ name:'routine-proof', version:'1' })
  cleanup.push(() => routine.close())
  await routine.connect(new StdioClientTransport({command:process.execPath, args:[join(root, 'browser/server.mjs')],
    env:{ AGENTHUB_CALLBACK_URL:api + '/internal/sessions/demo', AGENTHUB_CALLBACK_TOKEN:'fixture-agent',
      AGENTHUB_RUN_UID:'job', AGENTHUB_POD_UID:'pod', AGENTHUB_WORKDIR:root, AGENTHUB_SESSION_ID:'demo' }
  }))
  const tool = (await routine.listTools()).tools.find(t => t.name === 'browser_upload')
  const output = tool.description.match(/\/tmp\/agenthub-output-[a-zA-Z0-9]+/)[0]
  cleanup.push(() => rm(output, { recursive:true, force:true }))
  const file = join(output, 'weekly.csv')
  await writeFile(file, 'a,b')
  const run = async (name, args = {}) => {
    const reply = await routine.callTool({ name, arguments:args })
    assert.ok(!reply.isError, reply.content[0].text)
    return JSON.parse(reply.content[0].text)
  }
  const select = async source => {
    const { ref } = (await run('browser_snapshot')).elements[0]
    return (await run('browser_upload', { ref, files:[source] })).state
  }
  await portalPage.goto(site)
  assert.equal(await select({fileId:invoice}), 'routine')
  assert.equal(await select({path:workspace}), 'routine')
  assert.equal(await select({path:file}), 'uploaded')
  assert.equal(await portalPage.locator('#picker').evaluate(field => field.files[0].text()), 'a,b')
  await portalPage.goto(site + ':8443')
  assert.equal(await select({path:file}), 'routine')
  assert.equal(await portalPage.locator('#picker').evaluate(field => field.files.length), 0)
  assert.equal((await list()).uploads.filter(row => row.state === 'routine').length, 3)
  const refusal = async (state, text, count = 1, stale = false) => {
    const { ref } = (await run('browser_snapshot')).elements[0]
    if (stale) await portalPage.goto(site + '/another-page')
    const result = await run('browser_upload', { ref, files:Array.from({length:count}, () => ({ path:file })) })
    assert.equal(result.state, state)
    assert.match(result.message, text)
    assert.equal((await run('browser_upload_status', { id:result.id, waitMinutes:0 })).state, state)
  }
  await portalPage.goto(site)
  await refusal('field', /multiple files/, 2)
  await refusal('page_changed', /page changed/, 1, true)
  await portalPage.goto('http://portal.example.com/')
  await refusal('https', /require HTTPS/)
  await portalPage.goto(site)
  assert.equal(await (await fetch(api + '/fixture/in-flight', { method:'POST' })).json(), true)
  await refusal('busy', /in progress/)
  assert.equal((await list()).uploads.filter(row => row.state === 'routine').length, 7)
  console.log('Fresh routine output, approved origin, Files ID, workspace, other port and four distinct refusals passed')
} finally {
  for (const fn of cleanup.reverse()) await fn()
}
