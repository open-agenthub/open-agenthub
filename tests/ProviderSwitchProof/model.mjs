import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { gunzipSync, zstdDecompressSync } from 'node:zlib';
const root = fs.mkdtempSync('/tmp/provider-switch-model-');
for (const name of ['first', 'second']) {
 const work = path.join(root, name), bare = path.join(root, name + '.git');
 fs.mkdirSync(work);
 const git = args => execFileSync('git', args, { cwd: work, stdio: 'pipe' });
 git(['init', '-q', '-b', 'main']); git(['config', 'user.name', 'Proof']); git(['config', 'user.email', 'proof@example.com']);
 fs.writeFileSync(path.join(work, 'tracked.txt'), name + ' baseline\n');
 fs.writeFileSync(path.join(work, '.gitignore'), '.env\nnode_modules/\n');
 git(['add', 'tracked.txt', '.gitignore']); git(['commit', '-qm', 'Proof baseline']); git(['clone', '--bare', work, bare]);
 execFileSync('git', ['--git-dir=' + bare, 'update-server-info'], { stdio: 'pipe' });
}
let sequence = 0;
const records = [];
const issued = new Set();
function fileTurn(messages) {
 const parts = messages.flatMap(m => typeof m.content === 'string' ? [{text:m.content}] : m.content);
 const text = parts.map(part => part.text).join('\n');
 const marker = text.match(/START-FILE-[a-f0-9-]{36}/)?.[0];
 if (!marker) return null;
 const result = parts.find(part => part.tool_use_id === 'toolu-proof-read');
 return {
  marker, copies: text.split(marker).length - 1,
  missing: text.includes('[Files missing at start] ["notes.txt"]'),
  path: text.match(/local path "(\/workspace\/\.agenthub\/files\/[a-zA-Z0-9_-]+\/notes\.txt)"/)?.[1],
  hasPath: text.includes('local path "'),
  result: result && (JSON.stringify(result.content).match(/FILE-BYTES-[a-f0-9-]{36}/)?.[0] ?? 'unreadable')
 };
}
const handle = async (req, res) => {
 try {
  const url = new URL(req.url, 'http://example.com');
  if(req.headers.upgrade==='websocket'){res.statusCode=426;return res.end();}
  if (url.pathname === '/proof/requests') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(records)); }
  if (/^\/(first|second)\.git\//.test(url.pathname)) {
   const candidate = path.resolve(root, '.' + decodeURIComponent(url.pathname));
   if (!candidate.startsWith(root + path.sep)) { res.statusCode = 400; return res.end(); }
   try { res.setHeader('content-type','text/plain'); return res.end(fs.readFileSync(candidate)); }
   catch { res.statusCode = 404; return res.end(); }
  }
  if (url.pathname === '/api/oauth/profile') {
   res.setHeader('content-type','application/json');
   return res.end(JSON.stringify({account:{uuid:'11111111-1111-4111-8111-111111111111',email:'proof@example.com',email_address:'proof@example.com',display_name:'Proof'},organization:{uuid:'22222222-2222-4222-8222-222222222222',organization_type:'claude_pro',rate_limit_tier:'default_claude_pro',billing_type:'subscription'}}));
  }
  if (url.pathname.endsWith('/wham/accounts/check')) {
   res.setHeader('content-type','application/json');
   return res.end(JSON.stringify({accounts:[{id:'proof-account',workspace_backend_origin:'NO_CONSTRAINT',account_routing_override:'NO_CONSTRAINT',plan_type:'plus'}]}));
  }
  if (url.pathname.endsWith('/models')) {
   const ids = ['gpt-6.1-sol', 'gpt-6-sol', 'claude-opus-4-8'];
   res.setHeader('content-type','application/json');
   return res.end(JSON.stringify({ object:'list', data:ids.map(id=>({id,object:'model',type:'model',display_name:id,created_at:'2026-01-01T00:00:00Z'})), has_more:false }));
  }
  const chunks=[];let size=0;
  for await (const chunk of req) {size+=chunk.length;if(size>4*1024*1024){res.statusCode=413;return res.end();}chunks.push(chunk);}
  let raw=Buffer.concat(chunks); if(req.headers['content-encoding']==='gzip')raw=gunzipSync(raw);
  if(req.headers['content-encoding']==='zstd')raw=zstdDecompressSync(raw);
  const body=raw.length?JSON.parse(raw.toString()):{};
  const messages=JSON.stringify(body.messages??body.input??[]);
  const marker=[...messages.matchAll(/SWITCH-PROOF-\d+/g)].at(-1)?.[0]??'helper';

  const isMessages=url.pathname.includes('/messages');
  const supplied=req.headers['x-api-key']??String(req.headers.authorization??'').replace(/^Bearer /,'');
  const accepted = isMessages ? ['synthetic-claude-proof','synthetic-claude-subscription'] : ['synthetic-codex-proof','synthetic-codex-subscription'];
  if((isMessages || url.pathname.endsWith('/responses')) && !accepted.includes(supplied)){res.statusCode=401;return res.end('{}');}
  // Only count main turns: token estimates and helper requests can repeat the prompt.
  const start = isMessages && body.stream && body.tools?.some(tool => tool.name === 'Read')
    ? fileTurn(body.messages) : null;
  const answer = 'Answer ' + (start?.marker ?? marker);
  records.push({start,sequence:++sequence,agent:isMessages?'claude':url.pathname.endsWith('/responses')?'codex':null,authMode:supplied.endsWith('-subscription')?'Subscription':supplied.endsWith('-proof')?'ApiKey':null,route:url.pathname,marker,containsQueued:messages.includes('QUEUED-AFTER-HANDOVER'),containsCancelled:messages.includes('CANCEL-QUEUED'),containsResumed:messages.includes('OWNER-AFTER-RESUME-'),containsAfterCrash:messages.includes('OWNER-AFTER-CRASH-'),heldMarkers:[...new Set([...messages.matchAll(/HELD-(?:CHECKPOINT-(?:Claude|Codex)-(?:false|true)|SOURCE-(?:Claude|Codex))/g)].map(match=>match[0]))],deniedTool:body.messages?.some(message=>Array.isArray(message.content)&&message.content.some(item=>item.type==='tool_result'&&item.tool_use_id==='toolu-proof-deny'&&item.is_error===true))??false,characters:messages.length,markers:[...new Set([...messages.matchAll(/SWITCH-PROOF-\d+/g)].map(match=>match[0]))]});
  if(isMessages){
   if(url.pathname.includes('count_tokens')){res.setHeader('content-type','application/json');return res.end('{"input_tokens":10}');}
   const request=[...messages.matchAll(/Replacement request: ([0-9a-f-]{36})/g)].at(-1)?.[1];
   const read = start?.path && !start.result && !issued.has(start.marker);
   if (read) issued.add(start.marker);
   const tool = read ? { id: 'toolu-proof-read', name: 'Read' } : { id: 'toolu-proof-deny', name: 'Bash' };
   const askTool=read || marker==='SWITCH-PROOF-2'&&request&&body.tools?.some(tool=>tool.name==='Bash')&&!issued.has(request);
   if(askTool && !read)issued.add(request);
   const input=read ? {file_path:start.path} : {command:'printf unapproved > /workspace/provider-proof-not-authorized',description:'Verify preserved approval mode'};
   const message={id:crypto.randomUUID(),type:'message',role:'assistant',model:body.model,content:askTool?[{type:'tool_use',...tool,input}]:[{type:'text',text:answer}],stop_reason:askTool?'tool_use':'end_turn',usage:{input_tokens:10,output_tokens:5}};
   if(!body.stream){res.setHeader('content-type','application/json');return res.end(JSON.stringify(message));}
   res.setHeader('content-type','text/event-stream');
   const event=(type,value)=>res.write(`event: ${type}\ndata: ${JSON.stringify({type,...value})}\n\n`);
   event('message_start',{message:{...message,content:[],stop_reason:null}});
   event('content_block_start',{index:0,content_block:askTool?{type:'tool_use',...tool,input:{}}:{type:'text',text:''}});
   event('content_block_delta',{index:0,delta:askTool?{type:'input_json_delta',partial_json:JSON.stringify(input)}:{type:'text_delta',text:answer}});event('content_block_stop',{index:0});
   event('message_delta',{delta:{stop_reason:message.stop_reason,stop_sequence:null},usage:{output_tokens:5}});event('message_stop',{});return res.end();
  }
  if(url.pathname.endsWith('/responses')){
   res.setHeader('content-type','text/event-stream');
   for(const event of [{type:'response.created',response:{id:crypto.randomUUID()}},{type:'response.output_item.done',item:{type:'message',id:crypto.randomUUID(),role:'assistant',content:[{type:'output_text',text:answer}]}},{type:'response.completed',response:{id:crypto.randomUUID(),usage:{input_tokens:10,output_tokens:5,total_tokens:15}}}])res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
   return res.end();
  }
  res.setHeader('content-type','application/json');res.end('{}');
 }catch{res.statusCode=500;res.end('{}');console.error('Recording model fixture rejected a request.');}
};
const proxy = http.createServer(handle);
if(process.env.PROOF_TLS_CERT&&process.env.PROOF_TLS_KEY){
 const native = https.createServer({cert:fs.readFileSync(process.env.PROOF_TLS_CERT),key:fs.readFileSync(process.env.PROOF_TLS_KEY)},handle);
 // Native account hosts ignore the model override. Terminate only this proof's TLS traffic;
 // never tunnel a synthetic token to a real provider or disable certificate verification.
 proxy.on('connect',(request,socket,head)=>{
  if(!['api.anthropic.com:443','claude.ai:443','platform.claude.com:443'].includes(request.url)){socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');return;}
  socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  if(head.length)socket.unshift(head);
  native.emit('connection',socket);
 });
 native.listen(Number(process.env.PROOF_TLS_PORT||8443),'0.0.0.0');
}
proxy.listen(Number(process.env.PROOF_MODEL_PORT || 8080),'0.0.0.0');
