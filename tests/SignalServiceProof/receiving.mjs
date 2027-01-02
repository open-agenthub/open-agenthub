// receiving.mjs <signal-cli-rest-api from 0.102> <on-start|manual>: which messages arrive with two backends, a backend
// restart and a restart of signal-cli.
// Stand-in that behaves like signal-cli with --receive-mode=manual: it keeps messages until somebody subscribes.
import net from 'node:net'; import fs from 'node:fs'; import os from 'node:os'; import { spawn } from 'node:child_process'
const [bin, mode] = process.argv.slice(2), home = fs.mkdtempSync(os.tmpdir() + '/man-'), wait = ms => new Promise(r => setTimeout(r, ms))
fs.writeFileSync(home + '/jsonrpc2.yml', 'config:\n  <multi-account>:\n    tcp_port: 9601\n    fifo_pathname: unused\n')
let sock, subs = new Set(), next = 0, queue = [], n = 0; const calls = []
const flush = () => { while (queue.length && sock && (mode === 'on-start' || subs.size)) { const e = { account: '+15550000', envelope: { sourceNumber: '+15550001', timestamp: queue.shift(), dataMessage: { message: 'x' } } }
  if (mode === 'on-start') sock.write(JSON.stringify({ jsonrpc: '2.0', method: 'receive', params: e }) + '\n'); else for (const s of subs) sock.write(JSON.stringify({ jsonrpc: '2.0', method: 'receive', params: { subscription: s, result: e } }) + '\n') } }
const srv = net.createServer(s => { sock = s; subs = new Set(); let b = ''; s.on('error', () => {}); s.on('data', d => { b += d; let i; while ((i = b.indexOf('\n')) >= 0) { const m = JSON.parse(b.slice(0, i)); b = b.slice(i + 1); calls.push(m.method); let r = {}; if (m.method === 'subscribeReceive') subs.add(r = ++next); if (m.method === 'unsubscribeReceive') subs.delete(m.params.subscription); s.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: r }) + '\n'); setTimeout(flush, 100) } }); setTimeout(flush, 100) }).listen(9601, '127.0.0.1')
const p = spawn(bin, [`-signal-cli-config=${home}`, `-attachment-tmp-dir=${home}/`, `-avatar-tmp-dir=${home}/`], { stdio: 'ignore', env: { ...process.env, MODE: 'json-rpc', PORT: '9602', GIN_MODE: 'release', BUILD_VERSION: 'p', JSON_RPC_RECEIVE_MODE: mode } })
p.on('exit', c => console.log('  service ended', c)); for (let i = 0; i < 60; i++) { if (await fetch('http://127.0.0.1:9602/v1/about').then(r => r.ok, () => 0)) break; await wait(250) }
const open = async () => { const w = new WebSocket('ws://127.0.0.1:9602/v1/receive/' + encodeURIComponent('+15550000')); w.got = 0; w.state = 'open'; w.onmessage = e => { if (JSON.parse(e.data).envelope) w.got++ }; w.onclose = () => { w.state = 'closed' }; await new Promise((r, j) => { w.onopen = r; w.onerror = () => j('no ws') }); await wait(500); return w }
const send = async k => { for (let i = 0; i < k; i++) { queue.push(++n); flush(); await wait(30) } await wait(500) }
console.log('==', mode); let a = await open(); await send(3); console.log('  one hub, 3 sent:', a.got)
let b = await open(); await send(3); console.log('  two hubs, 3 sent: each', a.got - 3, b.got, '| subscriptions', subs.size)
b.close(); await wait(600); await send(3); console.log('  one of two leaves, 3 sent:', a.got - 6)
a.close(); await wait(600); await send(5); a = await open(); await wait(700); console.log('  nobody listens, 5 sent, hub comes back:', a.got)
const before = a.got; sock.destroy(); await wait(3500); await send(3); console.log('  signal-cli restarts, 3 sent:', a.got - before, '| websocket of the hub', a.state, '| subscriptions', subs.size)
a.close(); await wait(800); a = await open().catch(e => ({ got: e })); await wait(700); console.log('  hub connects anew:', a.got, '| calls', calls.join(' '))
p.kill('SIGKILL'); srv.close(); process.exit(0)
