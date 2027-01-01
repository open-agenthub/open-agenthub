import http from 'node:http'
import fs from 'node:fs'
import { spawn, execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'
const { R, CLI } = process.env
const [agent, variant='current'] = process.argv.slice(2)
const require = createRequire(R + '/rt/server.js')
const WS = require('ws')
const { Terminal } = require('@xterm/headless')
const home = R + '/home-' + agent
const id = crypto.randomUUID(), token = crypto.randomUUID(), port = 19731
let state, child, resumed = false, calls = [], screen, ws, checking = false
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
  if (input.includes('ORIGINAL_TOKEN') && json.stream && variant==='reminder' && !calls.length) {
    // The marker is the same one a successful write creates. The real CLI runs its Stop hooks.
    const { mark } = await import(R+'/rt/common/skill-reminder-hook.mjs')
    const key = agent==='codex' ? fs.readdirSync(home+'/.codex/sessions',{recursive:true})
      .find(name=>name.endsWith('.jsonl')).slice(-42,-6) : id
    mark({session_id:key,tool_name:'Write'},'work',{TMPDIR:home+'/tmp'})
  }
  if (variant==='reminder' && !checking && json.stream && input.includes('ORIGINAL_TOKEN') && input.includes('Before you finish:')) {
    checking = true
    console.log('reminder continuation')
    await sleep(6000)
    const result = await fetch(api+'/agenthub/runtime-drain',{method:'POST',headers:{'X-Agent-Token':token,'X-Agent-Idle-Pause':'1'}})
    console.log('pause during reminder',result.status)
    assert.equal(result.status,409)
    calls.push({continued:true})
  }
  if (input.includes('ORIGINAL_TOKEN') || input.includes('NEW_TOKEN') || input.includes('FOLLOW_TOKEN')) {
    const turn = { resumed, fresh:input.includes('NEW_TOKEN'), first:input.includes('ORIGINAL_TOKEN'), second:input.includes('FOLLOW_TOKEN'), history:input.includes('MOCK-REPLY'), stream: !!json.stream }
    console.log(req.url, turn)
    if (json.stream) calls.push(turn)
  }
    if (req.url.includes('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-model', object: 'model' }], models: [] })) }
    if (req.url.startsWith('/v1/messages')) {
      if (!json.stream) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } })) }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const ev = (type, data) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
      ev('message_start', { message: { id: 'msg_' + crypto.randomUUID(), type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } })
      ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'MOCK-REPLY' } })
      ev('content_block_stop', { index: 0 })
      ev('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } })
      ev('message_stop', {}); return res.end()
    }
    if (req.url.includes('/chat/completions')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const chunk = d => res.write('data: ' + JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'mock-model', choices: [d] }) + '\n\n')
      chunk({ index: 0, delta: { role: 'assistant', content: 'MOCK-REPLY' } })
      chunk({ index: 0, delta: {}, finish_reason: 'stop' })
      res.write('data: [DONE]\n\n'); return res.end()
    }
    if (req.url.includes('/responses')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const ev = (type, data) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
      const item = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'MOCK-REPLY', annotations: [] }] }
      ev('response.created', { response: { id: 'resp_1' } })
      ev('response.output_item.done', { output_index: 0, item })
      ev('response.completed', { response: { id: 'resp_1', usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } })
      return res.end()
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
    AGENTHUB_RESUME:resumed?'1':'0',AGENTHUB_REQUIRE_NATIVE_RESUME:resumed?'1':'0',
    AGENTHUB_STATE_GET_URL:base+'/state',AGENTHUB_STATE_PUT_URL:base+'/state',
    AGENTHUB_MODE:!resumed && variant==='convert'?'autonomous':'interactive',AGENTHUB_UI_MODE:'terminal',AGENTHUB_PROMPT:'ORIGINAL_TOKEN',
    AGENTHUB_MODEL_ENDPOINT_URL:base+'/v1',AGENTHUB_MODEL_API_KEY:'synthetic',AGENTHUB_MODEL_NAME:'mock-model',
    AGENTHUB_AUTH_MODE:'customendpoint',AGENTHUB_AUTO_APPROVE:'1',
    TERMINATION_MESSAGE_PATH:home+'/termination',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',
    OPENCODE_DISABLE_MODELS_FETCH:'1',OPENCODE_DISABLE_AUTOUPDATE:'1',
    OPENCODE_DISABLE_DEFAULT_PLUGINS:'1',OPENCODE_DISABLE_LSP_DOWNLOAD:'1',
    PROOF_MODEL_URL:base+'/v1',NO_PROXY:'127.0.0.1,localhost',HTTPS_PROXY:'http://127.0.0.1:1'
  }
  if (agent==='openclaw') Object.assign(env,{AGENTHUB_AUTH_MODE:'apikey',OPENAI_API_KEY:'synthetic',AGENTHUB_MODEL_NAME:''})
  const log = fs.openSync(R+'/'+agent+'-'+Number(resumed)+'.log','w')
  const args = ['bash',R+'/rt/'+agent+'/entrypoint.sh']
  if (agent==='codex' && variant==='reminder') args.unshift(R+'/proot','-b',R+'/rt/codex/requirements.toml:/etc/codex/requirements.toml')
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
  if (!resumed && variant==='convert') return
  await waitFor(async () => {
    ws=new WS('ws://127.0.0.1:'+port+'/?token='+token,{headers:{'X-Agent-Token':token}})
    ws.on('message', data=>screen.write(data.toString()))
    return new Promise(resolve=>{ws.once('open',()=>resolve(true));ws.on('error',()=>resolve(false))})
  },'socket')
  ws.send(JSON.stringify({type:'resize',cols:120,rows:36}))
  screen.onData(data=>{if(ws.readyState===1) ws.send(JSON.stringify({type:'input',data}))})
}
async function send(text) {
  ws.send(JSON.stringify({type:'input',data:text.startsWith('/') ? text : '\x1b[200~'+text+'\x1b[201~'}))
  await sleep(450)
  ws.send(JSON.stringify({type:'input',data:'\r'}))
}
try {
  await start()
  await waitFor(()=>calls.length,'first request')
  await sleep(4500)
  if (variant==='reminder') {
    await waitFor(()=>calls.some(c=>c.continued),'reminder')
  } else {
    if (variant==='clear') {
      await send(agent==='codex'?'/new':'/clear')
      if (agent === 'codex') {
        const shown = text => Array.from({length:36},(_,i)=>
          screen.buffer.active.getLine(screen.buffer.active.viewportY+i)?.translateToString(true)).some(l=>l.includes(text))
        await waitFor(()=>shown('Use current Git worktree') || shown('Ask Codex'),'new conversation')
        if (shown('Use current Git worktree')) ws.send(JSON.stringify({type:'input',data:'\r'}))
        await waitFor(()=>shown('Ask Codex'),'new composer')
      }
      await sleep(5500)
      await send('NEW_TOKEN')
      await waitFor(()=>calls.some(c=>c.fresh&&!c.first),'cleared conversation')
      await sleep(4000)
    }
    if (variant==='convert') await waitFor(()=>state?.length,'autonomous save')
    else {
      const drain=await fetch(api+'/agenthub/runtime-drain',{method:'POST',headers:{'X-Agent-Token':token,'X-Agent-Confirmed-Pause':'1'}})
      assert.equal(drain.status,200)
    }
    assert.ok(state?.length)
    await stop()
    fs.writeFileSync(R+'/'+agent+'.tgz',state)
    if (variant==='legacy') {
      const plain = R+'/'+agent+'.tar'
      fs.writeFileSync(plain,require('node:zlib').gunzipSync(state))
      const entry = execFileSync('tar',['tf',plain],{encoding:'utf8'}).split('\n').find(f=>f.endsWith('/agenthub-native-checkpoint.json'))
      assert.ok(entry)
      execFileSync('tar',['--delete','-f',plain,entry])
      state = require('node:zlib').gzipSync(fs.readFileSync(plain))
    }
    resumed=true
    await start()
    await sleep(agent==='openclaw'?14000:8000)
    assert.equal(calls.some(t=>t.resumed),false,'unexpected task after restore')
    await send('FOLLOW_TOKEN')
    await waitFor(()=>calls.some(c=>c.second),'follow-up')
    assert.ok(calls.some(c=>c.resumed&&c.second&&c.history&&(variant==='clear' ? c.fresh&&!c.first : c.first)))
  }
  console.log('PASS',agent,variant)
} finally {
  if (screen) fs.writeFileSync(R+'/'+agent+'.screen',Array.from({length:36},(_,i)=>screen.buffer.active.getLine(screen.buffer.active.viewportY+i)?.translateToString(true)).join('\n'))
  await stop()
  server.closeAllConnections()
  server.close()
}
