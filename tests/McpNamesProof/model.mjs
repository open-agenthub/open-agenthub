// Stand-in for the three model APIs: writes down the offered tools and calls each of them once.
import http from 'node:http'
import fs from 'node:fs'
const [port, out] = process.argv.slice(2)
const called = new Set()
let count = 0

function offered(body) {
  const tools = (body.tools || []).flatMap(tool => tool.type === 'namespace'
    ? tool.tools.map(inner => ({ namespace: tool.name, name: inner.name, text: inner.description }))
    : [{ name: tool.name || tool.function?.name, text: tool.description || tool.function?.description }])
  return tools.filter(tool => /ping of /.test(tool.text || ''))
}

http.createServer((request, response) => {
  let text = ''
  request.on('data', chunk => { text += chunk }).on('end', () => {
    let body = {}
    try { body = JSON.parse(text || '{}') } catch { /* Answered like an empty request. */ }
    const tools = offered(body)
    if (tools.length) fs.writeFileSync(out, tools.map(tool =>
      `${/ping of (\S+)/.exec(tool.text)[1]} as ${tool.namespace ? tool.namespace + ' ' : ''}${tool.name}\n`).sort().join(''))
    if (request.method === 'GET' || !body.stream) {
      response.writeHead(200, { 'content-type': 'application/json' })
      return response.end(JSON.stringify({ data: [{ id: 'local', object: 'model' }], input_tokens: 1, id: 'x', type: 'message', role: 'assistant',
        content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 },
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }))
    }
    const key = tool => `${tool.namespace || ''}/${tool.name}`
    const next = tools.find(tool => !called.has(key(tool)))
    if (next) called.add(key(next))
    const id = `x${++count}`
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = event => response.write(`${event.type ? `event: ${event.type}\n` : ''}data: ${JSON.stringify(event)}\n\n`)
    if (request.url.includes('/messages')) {
      send({ type: 'message_start', message: { id, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } })
      send({ type: 'content_block_start', index: 0, content_block: next ? { type: 'tool_use', id: `toolu_${id}`, name: next.name, input: {} } : { type: 'text', text: '' } })
      send({ type: 'content_block_delta', index: 0, delta: next ? { type: 'input_json_delta', partial_json: '{}' } : { type: 'text_delta', text: 'done' } })
      send({ type: 'content_block_stop', index: 0 })
      send({ type: 'message_delta', delta: { stop_reason: next ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } })
      send({ type: 'message_stop' })
    } else if (request.url.includes('/responses')) {
      send({ type: 'response.created', response: { id } })
      send({ type: 'response.output_item.done', output_index: 0, item: next
        ? { type: 'function_call', id: `fc_${id}`, call_id: `call_${id}`, name: next.name, ...(next.namespace ? { namespace: next.namespace } : {}), arguments: '{}' }
        : { type: 'message', id: `m_${id}`, role: 'assistant', content: [{ type: 'output_text', text: 'done' }] } })
      send({ type: 'response.completed', response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })
    } else {
      const chunk = (delta, finish_reason = null) => send({ id, object: 'chat.completion.chunk', created: 1, model: 'local', choices: [{ index: 0, delta, finish_reason }] })
      chunk(next ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_${id}`, type: 'function', function: { name: next.name, arguments: '{}' } }] } : { role: 'assistant', content: 'done' })
      chunk({}, next ? 'tool_calls' : 'stop')
      response.write('data: [DONE]\n\n')
    }
    response.end()
  })
}).listen(Number(port), '127.0.0.1')
