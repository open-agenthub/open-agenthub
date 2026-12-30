import { describe, expect, it } from 'vitest'
import { failureText } from './errors.js'

describe('failureText', () => {
  it.each([
    [400, '{"error":"Invalid repository URL."}', 'Invalid repository URL.'],
    [400, 'Name is required.', 'Name is required.'],
    [400, '"Name is required."', 'Name is required.'],
    [400, '{"title":"One or more validation errors occurred.","errors":{"Title":["The title is too long."]}}', 'The title is too long.'],
    [409, '{"title":"Stored credentials changed","detail":"Refresh the token list."}', 'Refresh the token list.'],
    [500, '{"error":"The pod did not stop."}', 'The pod did not stop.']
  ])('%s: says what the hub says', (status, text, said) => expect(failureText(status, text)).toBe(said))

  it.each([
    [502, '<html><head><title>502 Bad Gateway</title></head><body>nginx</body></html>', 'The server is not responding right now (HTTP 502). Try again in a moment.'],
    [503, 'upstream connect error or disconnect/reset before headers', 'The server is not responding right now (HTTP 503). Try again in a moment.'],
    [500, 'System.InvalidOperationException: boom\n   at AgentHub.Api.Services.X.Y()', 'The request failed (HTTP 500).'],
    [500, '{"error":"System.InvalidOperationException: boom"}', 'The request failed (HTTP 500).'],
    [500, '{"title":"An error occurred","detail":"Npgsql.NpgsqlException at 10.0.0.1"}', 'The request failed (HTTP 500).'],
    [400, 'Sorry\n   at Foo.Bar() in /src/Foo.cs:line 3', 'The request failed (HTTP 400).'],
    [403, 'Forbidden', 'You are not allowed to do this (HTTP 403).'],
    [404, '', 'This was not found. It may have been deleted (HTTP 404).'],
    [400, 'Proxy error: <html>oops</html>', 'The request failed (HTTP 400).'],
    [500, '{"error":"Proxy error: <br/>oops"}', 'The request failed (HTTP 500).'],
    [400, '{"error":"file_access_denied"}', 'The request failed (HTTP 400).'],
    [418, '{"type":"x","traceId":"abc"}', 'The request failed (HTTP 418).']
  ])('%s: never prints a page, a stack trace or a code', (status, text, said) => expect(failureText(status, text)).toBe(said))

  it.each([
    ['{"error":"Could not reach https://files.example.com/a/b.png?X-Signature=abc&part=1."}', 'Could not reach https://files.example.com/a/b.png.'],
    ['Failed: "https://files.example.com?sig=abc#t", then wss://x.example.com/ws#token=1 (twice)', 'Failed: "https://files.example.com", then wss://x.example.com/ws (twice)'],
    ['Is https://git.example.com/a.git right? Check it.', 'Is https://git.example.com/a.git right? Check it.'],
    ['The value must be < 5 and > 1.', 'The value must be < 5 and > 1.']
  ])('leaves out what follows the address: %s', (text, said) => expect(failureText(400, text)).toBe(said))

  it('shortens a sentence that would fill the page', () => {
    expect(failureText(400, 'a '.repeat(400))).toHaveLength(300)
  })
})
