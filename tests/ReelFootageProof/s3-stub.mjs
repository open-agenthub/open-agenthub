// Object-storage stand-in for retakes. rig.sh points the backend at an S3 endpoint on :3910 that
// nothing serves, and deleting a session fails with a 500 when it removes the session's archive,
// so the previous take's session stayed in the list. Accepts writes and deletes, has no objects.
// Usage: node s3-stub.mjs [port]
import http from 'node:http'
http.createServer((req, res) => {
  req.resume()
  if (req.method === 'PUT' || req.method === 'DELETE' || req.method === 'POST') { res.writeHead(req.method === 'DELETE' ? 204 : 200, { ETag: '"0"' }); return res.end() }
  // A listing (the archive's prefix, before a delete) is an empty bucket, not an error.
  if (req.method === 'GET' && /[?&](list-type|prefix|delimiter)=/.test(req.url)) {
    res.writeHead(200, { 'Content-Type': 'application/xml' })
    return res.end('<?xml version="1.0"?><ListBucketResult><KeyCount>0</KeyCount><IsTruncated>false</IsTruncated></ListBucketResult>')
  }
  res.writeHead(404, { 'Content-Type': 'application/xml' })
  res.end('<?xml version="1.0"?><Error><Code>NoSuchKey</Code><Message>none</Message></Error>')
}).listen(Number(process.argv[2] || 3910), '127.0.0.1')
