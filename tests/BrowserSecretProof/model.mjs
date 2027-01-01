// Stands in for the model provider, for Claude Code (/v1/messages) and Codex (/v1/responses). It walks
// through a fixed list of tool calls and keeps every request body: what the model would have been sent.
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'

const SITE = 'https://signin.example', OTHER = 'https://other.example'
const browser = name => ['agenthub_browser', `browser_${name}`]
const refOf = (text, name) => {
  const found = new RegExp(`"ref":"(e\\d+-\\d+)"[^{}]*"name":"${name}"|"name":"${name}"[^{}]*"ref":"(e\\d+-\\d+)"`).exec(text)
  return found?.[1] || found?.[2] || 'e0-0'
}
// Each step sees the text of all results so far; `last` is the one before it.
const signIn = field => [
  () => [...browser('navigate'), { url: `${SITE}/` }],
  () => [...browser('snapshot'), {}],
  last => [...browser('type'), { ref: refOf(last, 'Password'), ...field }],
  () => [...browser('screenshot'), {}],
  () => [...browser('snapshot'), {}],
  last => [...browser('click'), { ref: refOf(last, 'Sign in') }],
  () => [...browser('snapshot'), {}],
]
export const PLANS = {
  ask: [
    () => ['agenthub_sessions', 'secret_request', { name: 'shop-login', delivery: 'browser', site: SITE, purpose: 'Sign in to the shop', waitMinutes: 5 }],
    () => [...browser('navigate'), { url: `${OTHER}/` }],
    () => [...browser('snapshot'), {}],
    last => [...browser('type'), { ref: refOf(last, 'Password'), secret: 'shop-login' }],
    ...signIn({ secret: 'shop-login' }),
  ],
  have: signIn({ secret: 'shop-login' }),
  // As `ask`, but nobody is there: the other website stays refused.
  get routine() { return this.ask.slice(1) },
  // The control run: the old way, with the value as a text from the model.
  control: value => signIn({ text: value }),
}

export function startModel({ port, dir, control }) {
  const state = { calls: [], final: '' }
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      let json = {}
      try { json = JSON.parse(body) } catch { /* a probe without a body */ }
      const marker = /PLAN-(ask|have|routine|control)/.exec(body)?.[1]
      if (marker) fs.appendFileSync(`${dir}/model-requests.jsonl`, body + '\n')
      const plan = marker && (marker === 'control' ? PLANS.control(control) : PLANS[marker])
      if (req.url.includes('count_tokens')) return send(res, { input_tokens: 10 })
      if (req.url.includes('/messages')) return messages(json, res, plan)
      if (req.url.includes('/responses')) return responses(json, res, plan)
      send(res, { object: 'list', data: [], models: [] })
    })
  })
  const send = (res, value) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
  // What comes next after `results`: a tool call, or the closing text, which repeats what the page said.
  const next = (plan, results) => {
    const step = plan[results.length]
    if (step) { const [server, tool, input] = step(results.at(-1) || ''); state.calls.push({ tool, input }); return { server, tool, input } }
    state.final = `Signed in. The page says: ${/Welcome[^"\\]*/.exec(results.at(-1) || '')?.[0] || '(nothing)'}`
    return { text: state.final }
  }

  function messages(json, res, plan) {
    const blocks = (json.messages || []).flatMap(message => Array.isArray(message.content) ? message.content : [])
    const results = blocks.filter(block => block.type === 'tool_result')
      .map(block => typeof block.content === 'string' ? block.content : (block.content || []).map(part => part.text || '').join(''))
    if (!json.stream || !plan || !json.tools?.length) return send(res, { id: 'm', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'Shop' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } })
    const step = next(plan, results)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    event('message_start', { message: { id: `msg_${crypto.randomUUID()}`, type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } })
    if (step.text) {
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: step.text } })
    } else {
      event('content_block_start', { index: 0, content_block: { type: 'tool_use', id: `toolu_${crypto.randomUUID().replaceAll('-', '')}`, name: `mcp__${step.server}__${step.tool}`, input: {} } })
      event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(step.input) } })
    }
    event('content_block_stop', { index: 0 })
    event('message_delta', { delta: { stop_reason: step.text ? 'end_turn' : 'tool_use' }, usage: { output_tokens: 1 } })
    event('message_stop', {})
    res.end()
  }

  function responses(json, res, plan) {
    const input = Array.isArray(json.input) ? json.input : []
    if (!json.stream) return send(res, { id: 'r', object: 'response', status: 'completed', output: [] })
    const output = value => typeof value === 'string' ? value : (value || []).map(part => part.text || '').join('')
    // An output repeats the JSON of the result as an escaped string.
    const results = input.filter(item => item.type === 'function_call_output').map(item => output(item.output).replaceAll('\\"', '"'))
    const searched = input.some(item => item.type === 'tool_search_output')
    let item
    if (!plan || !json.tools?.length) item = { type: 'message', role: 'assistant', id: 'msg', content: [{ type: 'output_text', text: 'Shop' }] }
    else if (!searched && json.tools.some(tool => tool.type === 'tool_search')) item = { type: 'tool_search_call', call_id: `search_${crypto.randomUUID()}`, status: 'completed', execution: 'client', arguments: { query: 'browser navigate snapshot type click screenshot', limit: 20 } }
    else {
      const step = next(plan, results)
      item = step.text ? { type: 'message', role: 'assistant', id: `msg_${crypto.randomUUID()}`, content: [{ type: 'output_text', text: step.text }] }
        : { type: 'function_call', call_id: `call_${crypto.randomUUID()}`, namespace: `mcp__${step.server}`, name: step.tool, arguments: JSON.stringify(step.input) }
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    const id = `resp_${crypto.randomUUID()}`
    event('response.created', { response: { id } })
    event('response.output_item.done', { item, output_index: 0 })
    event('response.completed', { response: { id, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } })
    res.end()
  }
  return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve({ state, close: () => server.close() })))
}
