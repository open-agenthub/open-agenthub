import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (id == null) continue
  if (process.argv[2]) appendFileSync(process.argv[2], method + '\n')
  if (!['initialize', 'tools/list', 'tools/call'].includes(method)) {
    console.log(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }))
    continue
  }
  const result = method === 'initialize'
    ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'good', version: '1' } }
    : method === 'tools/list'
      ? { tools: [{ name: 'proof_hello', description: 'Say hello', inputSchema: { type: 'object', properties: {} } }] }
      : { content: [{ type: 'text', text: 'Hello from good' }] }
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
}
