import https from 'node:https'
import fs from 'node:fs'

const tls = { key: fs.readFileSync('key.pem'), cert: fs.readFileSync('cert.pem') }
for (const port of [18443, 19443, 20443]) {
  https.createServer(tls, (req, res) => {
    if (port !== 18443) {
      fs.appendFileSync('hangs', String(port) + '\n')
      return
    }
    res.setHeader('content-type', 'application/json')
    if (req.url.startsWith('/api/v1/version')) return res.end('{"version":"17.0.5+gitea-1.22.0"}')
    const login = req.headers.authorization?.endsWith('new') ? 'second' : 'first'
    fs.appendFileSync('users', login + '\n')
    res.end(JSON.stringify({ id: 1, login, username: login, email: login + '@example.com' }))
  }).listen(port, '127.0.0.1')
}
