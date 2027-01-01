// Stand-in for the hub: refuses two servers by their configured names and logs what it is asked.
import http from 'node:http'
http.createServer((request, response) => {
  let body = ''
  request.on('data', chunk => { body += chunk }).on('end', () => {
    let tool = ''
    try { tool = JSON.parse(body).tool ?? '' } catch { /* Not every request has a body. */ }
    const decision = /^mcp__(?:docs\.example|x-y)__/.test(tool) ? 'deny' : 'allow'
    console.log(JSON.stringify({ url: request.url, tool, decision, body: body.slice(0, 600) }))
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ decision, restricted: true, reason: 'test' }))
  })
}).listen(18092, '127.0.0.1')
