// Scripted mock model for the #613 proof. It plays an agent that asks its owner a decision with
// decision_request, then repeats the tool's answer in its final message. It answers the
// Anthropic Messages API (Claude Code) and the OpenAI Responses API (Codex), records every
// request, and appends one line per step to <outdir>/model.log.
//   node model.mjs <port> <outdir>
import fs from 'node:fs';
import http from 'node:http';

const port = Number(process.argv[2] || 18613);
const out = process.argv[3] || '.';
fs.mkdirSync(`${out}/requests`, { recursive: true });
const log = line => fs.appendFileSync(`${out}/model.log`, `${new Date().toISOString()} ${line}\n`);
let n = 0;

const MARK = 'PROOF-613';
const ARGS = {
  question: 'Deploy release 2.4 to production now?',
  options: ['Deploy now', 'Wait until Monday'],
  // Left out unless a run sets it: typed answers have to work for an agent that never heard of them.
  ...(process.env.ALLOW_TEXT ? { allowText: process.env.ALLOW_TEXT === '1' } : {}),
  context: 'All 312 tests pass.\nThe database migration cannot be rolled back.',
  urgency: 'high',
  deadlineMinutes: 120,
  waitMinutes: Number(process.env.WAIT_MINUTES || 5)
};

const text = value => typeof value === 'string' ? value : JSON.stringify(value ?? '');

function anthropic(body, res) {
  const messages = body.messages ?? [];
  const all = JSON.stringify(messages);
  const tools = (body.tools ?? []).map(t => t.name);
  const results = messages.flatMap(m => Array.isArray(m.content) ? m.content : [])
    .filter(b => b.type === 'tool_result' && String(b.tool_use_id).startsWith('toolu_decision'));
  let blocks;
  if (results.length) {
    const result = text(results.at(-1).content);
    log(`claude tool_result ${result}`);
    blocks = [{ type: 'text', text: `DECIDED ${result}` }];
  } else if (all.includes(MARK) && tools.includes('mcp__agenthub_sessions__decision_request')) {
    log(`claude tool_use decision_request (tools offered: ${tools.filter(t => t.includes('decision')).join(',')})`);
    blocks = [{ type: 'tool_use', id: `toolu_decision_${n}`, name: 'mcp__agenthub_sessions__decision_request', input: ARGS }];
  } else if (all.includes(MARK) && tools.includes('ToolSearch') && !all.includes('toolu_search')) {
    // Claude Code defers MCP tools: the model only sees ToolSearch until it loads the tool.
    log('claude tool_use ToolSearch select:decision_request');
    blocks = [{ type: 'tool_use', id: `toolu_search_${n}`, name: 'ToolSearch',
      input: { query: 'select:mcp__agenthub_sessions__decision_request', max_results: 1 } }];
  } else {
    if (all.includes(MARK)) log(`claude NO decision tool offered: ${tools.join(',')}`);
    blocks = [{ type: 'text', text: 'ok' }];
  }
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ id: `msg_${n}`, type: 'message', role: 'assistant', model: body.model, content: blocks,
      stop_reason: blocks[0].type === 'tool_use' ? 'tool_use' : 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  ev('message_start', { message: { id: `msg_${n}`, type: 'message', role: 'assistant', model: body.model, content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  blocks.forEach((b, index) => {
    if (b.type === 'text') {
      ev('content_block_start', { index, content_block: { type: 'text', text: '' } });
      ev('content_block_delta', { index, delta: { type: 'text_delta', text: b.text } });
    } else {
      ev('content_block_start', { index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } });
      ev('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
    }
    ev('content_block_stop', { index });
  });
  ev('message_delta', { delta: { stop_reason: blocks[0].type === 'tool_use' ? 'tool_use' : 'end_turn', stop_sequence: null },
    usage: { output_tokens: 1 } });
  ev('message_stop', {});
  res.end();
}

// Codex defers MCP tools behind tool_search: search first, then call the tool in its namespace.
function responses(body, res) {
  const input = Array.isArray(body.input) ? body.input : [];
  const all = JSON.stringify(input);
  const id = `r${n}`;
  let items;
  const output = input.find(i => i.type === 'function_call_output' && i.call_id === 'call_decision');
  if (output) {
    const result = text(output.output);
    log(`codex function_call_output ${result}`);
    items = [{ type: 'message', role: 'assistant', id: `m${id}`, content: [{ type: 'output_text', text: `DECIDED ${result}` }] }];
  } else if (input.some(i => i.type === 'tool_search_output' && i.call_id === 'call_search')) {
    const found = JSON.stringify(input.find(i => i.type === 'tool_search_output'));
    log(`codex tool_search_output has decision_request: ${found.includes('decision_request')}`);
    items = [{ type: 'function_call', id: `fc${id}`, call_id: 'call_decision', name: 'decision_request',
      namespace: 'mcp__agenthub_sessions', arguments: JSON.stringify(ARGS) }];
  } else if (all.includes(MARK) && !all.includes('call_search')) {
    log('codex tool_search_call decision_request');
    items = [{ type: 'tool_search_call', id: `ts${id}`, call_id: 'call_search', status: 'completed', execution: 'client',
      arguments: { query: 'decision_request ask owner decide', limit: 5 } }];
  } else {
    items = [{ type: 'message', role: 'assistant', id: `m${id}`, content: [{ type: 'output_text', text: 'ok' }] }];
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end([
    { type: 'response.created', response: { id } },
    ...items.map(item => ({ type: 'response.output_item.done', item })),
    { type: 'response.completed', response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }
  ].map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
}

http.createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString();
    const path = new URL(req.url, 'http://x').pathname;
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch { /* not json */ }
    n += 1;
    if (req.method === 'POST') fs.writeFileSync(`${out}/requests/${String(n).padStart(3, '0')}${path.replaceAll('/', '_')}.json`, raw);
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ object: 'list', data: [{ id: 'gpt-5.1', object: 'model', created: 0, owned_by: 'mock' }], models: [] }));
    }
    if (path.startsWith('/v1/messages')) {
      if (path.includes('count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end('{"input_tokens":10}');
      }
      return anthropic(body, res);
    }
    if (path.endsWith('/responses')) return responses(body, res);
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
}).listen(port, '127.0.0.1', () => console.log(`mock model on ${port}`));
