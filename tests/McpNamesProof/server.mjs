// One MCP server over stdio. Writes down when its tool really runs.
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const name = process.argv[2]
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (id == null) continue
  const result = {
    initialize: () => ({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'sample', version: '1' } }),
    'tools/list': () => ({ tools: [{ name: 'ping', description: `ping of ${name}`, inputSchema: { type: 'object', properties: {} } }] }),
    'tools/call': () => { appendFileSync('/tmp/ran.log', name + '\n'); return { content: [{ type: 'text', text: 'pong' }] } }
  }[method]
  console.log(JSON.stringify({ jsonrpc: '2.0', id, ...(result ? { result: result() } : { error: { code: -32601, message: 'Method not found' } }) }))
}
