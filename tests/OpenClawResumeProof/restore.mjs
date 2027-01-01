import http from 'node:http'
import fs from 'node:fs'
import { spawn, execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'
const { R, CLI } = process.env
const agent='openclaw', variant=process.argv[2] || 'current'
const require = createRequire(R + '/rt/server.js')
const WS = require('ws')
const { Terminal } = require('@xterm/headless')
const home = R + '/home-' + agent
const id = crypto.randomUUID(), token = crypto.randomUUID(), port = 19731
let state, child, resumed = false, calls = [], screen, ws, output = ''
const server = http.createServer(async (req,res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks)
  const respond = value => { res.setHeader('content-type','application/json'); res.end(JSON.stringify(value)) }
  if (req.url === '/state') {
    if (req.method === 'PUT') { state = raw; return res.end() }
    return res.end(state)
  }
  if (req.url.startsWith('/internal/')) return respond({allowed:true,decision:'allow',messages:[]})
  let json = {}
  try { json = JSON.parse(raw) } catch {}
  const input = JSON.stringify(json.input || json.messages || [])
  if (input.includes('ORIGINAL_TOKEN') || input.includes('NEW_TOKEN') || input.includes('FOLLOW_TOKEN')) {
    const turn = { resumed, fresh:input.includes('NEW_TOKEN'), first:input.includes('ORIGINAL_TOKEN'), second:input.includes('FOLLOW_TOKEN'), history:input.includes('MOCK-REPLY'), stream: !!json.stream }
    console.log(req.url, turn)
    if (json.stream) calls.push(turn)
  }
    if (req.url.includes('/chat/completions')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const chunk = d => res.write('data: ' + JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'mock-model', choices: [d] }) + '\n\n')
      chunk({ index: 0, delta: { role: 'assistant', content: 'MOCK-REPLY' } })
      chunk({ index: 0, delta: {}, finish_reason: 'stop' })
      res.write('data: [DONE]\n\n'); return res.end()
    }
    res.writeHead(404); res.end()
})
await new Promise(resolve => server.listen(0,'127.0.0.1',resolve))
const base = 'http://127.0.0.1:' + server.address().port
const api = 'http://127.0.0.1:' + port
async function waitFor(fn, name) {
  for (let i=0;i<240;i++) {
    if (await fn()) return
    if (child.exitCode != null) break
    await sleep(250)
  }
  throw Error('Timed out waiting for '+name)
}
async function stop() {
  ws?.terminate()
  screen?.dispose()
  if (child?.pid) {
    try { process.kill(-child.pid, 'SIGTERM') } catch {}
    await sleep(1500)
    try { process.kill(-child.pid, 'SIGKILL') } catch {}
  }
}
async function start() {
  fs.rmSync(home,{recursive:true,force:true})
  fs.mkdirSync(home)
  const env = {
    PATH:R+'/bin:'+CLI+':/usr/local/bin:/usr/bin:/bin',HOME:home,TERM:'xterm-256color',LANG:'C.UTF-8',
    NODE_OPTIONS:'--max-old-space-size=1024',npm_config_offline:'true',
    AGENTHUB_CALLBACK_TOKEN:token,AGENTHUB_CALLBACK_URL:base+'/internal/sessions/proof',
    AGENTHUB_WORKDIR:R+'/ws',AGENTHUB_HAS_REPO:'1',AGENTHUB_SESSION_ID:'proof',AGENTHUB_PORT:String(port),
    AGENTHUB_SKILLS_SYNC_SECONDS:'0',AGENTHUB_SKILLS_MCP_ENABLED:'0',
    AGENTHUB_CLAUDE_SESSION_ID:id,AGENTHUB_NATIVE_SESSION_ID:id,
    AGENTHUB_RESUME:resumed?'1':'0',
    AGENTHUB_STATE_GET_URL:base+'/state',AGENTHUB_STATE_PUT_URL:base+'/state',
    AGENTHUB_MODE:!resumed && variant==='convert'?'autonomous':'interactive',AGENTHUB_UI_MODE:'terminal',
    AGENTHUB_PROMPT:!resumed && variant==='empty'?'':'ORIGINAL_TOKEN',
    AGENTHUB_AUTH_MODE:'apikey',OPENAI_API_KEY:'synthetic',TERMINATION_MESSAGE_PATH:home+'/termination',
    PROOF_MODEL_URL:base+'/v1',NO_PROXY:'127.0.0.1,localhost',HTTPS_PROXY:'http://127.0.0.1:1'
  }
  const log = fs.openSync(R+'/'+agent+'-'+Number(resumed)+'.log','w')
  const args = ['bash',R+'/rt/'+agent+'/entrypoint.sh']
  child=spawn(args.shift(),args,{env,detached:true,cwd:R+'/ws',stdio:['ignore',log,log]})
  fs.closeSync(log)
  const group = child.pid
  const monitor = setInterval(() => {
    if (Number(fs.readFileSync("/sys/fs/cgroup/memory.current")) > 5_800_000_000) {
      try { process.kill(-group,"SIGKILL") } catch {}
      console.error("memory stop")
    }
  },100)
  child.once("exit",()=>clearInterval(monitor))
  screen=new Terminal({cols:120,rows:36,allowProposedApi:true})
  output = ''
  if (!resumed && variant==='convert') return
  await waitFor(async () => {
    ws=new WS('ws://127.0.0.1:'+port+'/?token='+token,{headers:{'X-Agent-Token':token}})
    ws.on('message', data=>{ output += data.toString(); screen.write(data.toString()) })
    return new Promise(resolve=>{ws.once('open',()=>resolve(true));ws.on('error',()=>resolve(false))})
  },'socket')
  ws.send(JSON.stringify({type:'resize',cols:120,rows:36}))
  screen.onData(data=>{if(ws.readyState===1) ws.send(JSON.stringify({type:'input',data}))})
}
async function send(text) {
  ws.send(JSON.stringify({type:'input',data:text}))
  await sleep(450)
  ws.send(JSON.stringify({type:'input',data:'\r'}))
}
async function run() {
  await start()
  if (variant==='empty') await waitFor(()=>output.includes('local ready'),'empty terminal')
  else await waitFor(()=>calls.length,'first request')
  await sleep(4500)
  if (variant==='other' || variant==='new') {
    await send(variant==='new'?'/new':'/session über uns:mai')
    await sleep(3500)
    await send('NEW_TOKEN')
    await waitFor(()=>calls.some(c=>c.fresh&&!c.first),'new chat')
    await sleep(3000)
  }
  if (variant === 'account') {
    screen.reset()
    resumed = true
    const response = await fetch(api+'/agenthub/credentials', {
      method:'PUT', headers:{'X-Agent-Token':token, 'X-Agent-Provider':'OpenClaw'},
      body: JSON.stringify({ version:1, profiles:{ 'openai:local':{type:'api_key', provider:'openai', key:'synthetic'} } })
    })
    assert.equal(response.status,202)
    assert.equal((await response.json()).restarting,true)
  } else {
    if (variant==='convert') await waitFor(()=>state?.length,'autonomous state')
    else {
    const drain=await fetch(api+'/agenthub/runtime-drain',{method:'POST',headers:{'X-Agent-Token':token,'X-Agent-Confirmed-Pause':'1'}})
    assert.equal(drain.status,200)
    }
    assert.ok(state?.length)
    await stop()
    fs.writeFileSync(R+'/'+agent+'.tgz',state)
    if (variant==='missing') {
      const sessionDir = home+'/.openclaw/agents/main/sessions'
      for (const name of fs.readdirSync(sessionDir))
        if (name.endsWith('.jsonl')) fs.unlinkSync(sessionDir+'/'+name)
      state = execFileSync('tar',['czf','-','-C',home,'.openclaw'],{maxBuffer:32*1024*1024})
    }
    resumed=true
    await start()
    if (variant==='missing') {
      await waitFor(()=>fs.existsSync(home+'/termination'),'missing chat notice')
      assert.match(fs.readFileSync(home+'/termination','utf8'), /saved chat/)
      assert.equal(calls.some(t=>t.resumed),false)
      console.log('PASS missing')
      return
    }
  }
  if (variant==='empty') {
    await waitFor(()=>output.includes('no saved chat yet') && output.includes('local ready'),'notice in empty terminal')
    assert.equal(calls.length,0)
    await send('FOLLOW_TOKEN')
    await waitFor(()=>calls.some(c=>c.second&&!c.first),'first message')
    console.log('PASS empty')
    return
  }
  const changed = variant === 'new' || variant === 'other'
  await waitFor(()=>{
    const lines=Array.from({length:36},(_,i)=>screen.buffer.active.getLine(screen.buffer.active.viewportY+i)?.translateToString(true)).join('\n')
    return lines.includes(changed?'NEW_TOKEN':'ORIGINAL_TOKEN') && lines.includes('MOCK-REPLY')
  },'restored terminal in Workspace')
  assert.equal(calls.some(t=>t.resumed),false,'unexpected task after restore')
  await send('FOLLOW_TOKEN')
  await waitFor(()=>calls.some(c=>c.second),'follow-up')
  assert.ok(calls.some(c=>c.resumed&&c.second&&c.history&&(changed ? c.fresh&&!c.first : c.first)))
  console.log('PASS',agent,variant)
}
try { await run() } finally {
  if (screen) fs.writeFileSync(R+'/'+agent+'.screen',Array.from({length:36},(_,i)=>screen.buffer.active.getLine(screen.buffer.active.viewportY+i)?.translateToString(true)).join('\n'))
  await stop()
  server.closeAllConnections()
  server.close()
}
