# Browser cookies survive a failed restore

Shows with a real Chromium, the real supervisor and a local hub and storage that a browser which
could not read its stored cookies does not replace them (#963, `docs/browser-security.md`).

Every case signs in to a small site, starts a second browser while the storage misbehaves, lets the
storage recover while that browser still runs, and starts a third one. The third has to be signed
in. Two more cases store cookies Chromium refuses. The last check searches the log for the cookie.

```bash
cd browser-runtime && npm ci --ignore-scripts && cd ..
export AGENTHUB_TEST_BROWSER_EXECUTABLE=/path/to/chrome-headless-shell
NODE_OPTIONS=--max-old-space-size=1024 timeout 300 node tests/BrowserCookieRestoreProof/proof.mjs
```

To see it fail, pass an older supervisor. It has to lie in `browser-runtime`, where its import
resolves:

```bash
git show 5ff24fd5:browser-runtime/supervisor.mjs > browser-runtime/old-supervisor.mjs
timeout 60 node tests/BrowserCookieRestoreProof/proof.mjs browser-runtime/old-supervisor.mjs
rm browser-runtime/old-supervisor.mjs
```

At 5ff24fd5 the first four cases fail and the fifth never ends, because that supervisor waits for the
body without a limit. At 84300cee four cases fail: both maintenance pages, the endless body and the
refused cookies.

It takes about 20 seconds. Only the first case keeps the real pauses between attempts. Not covered: the built image, the
hub, and a Chromium that never answers a cookie call. The last is a unit test, because a real one
cannot be made to do it on demand.
