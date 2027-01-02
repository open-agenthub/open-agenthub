# Last sign-in check

Run on Linux with Python 3, Bash, Git, Node and the runtime dependencies including
a working native node-pty. From a session image with matching dependencies run

```sh
NODE_PATH=/opt/session-agent/node_modules python3 tests/SignInStopProof/run.py
```

Alternatively use the absolute path of a built session-agent node_modules.
The script copies the shipped entrypoint, watcher, driver and server into a private
directory with image paths relocated. It starts them with an isolated home, a
synthetic sign-in, a local HTTP callback and a sleeping CLI stand-in in a real PTY.
It never signs in or contacts a provider. The test writes a renewal to the file the
CLI uses and sends the stop signal only to the server.

Arguments select cases. `renew` expects the new file once, `same` expects no upload,
and `key` and `endpoint` check that starts without a watcher clear a stale PID. `blocked`
holds the response past the five-second watcher deadline. `busy` waits for the real
30-second poll, changes the file while the callback is held and expects both versions
in order. The key case skips Claude and the endpoint case skips Cursor. The full run takes several minutes.

To compare another checkout, set PROOF_SOURCE to its absolute agent-runtime directory.
For example, set PROOF_AGENTS=claude and pass `same renew` on both revisions. A slow
stop on the earlier revision fails the elapsed-time assertion after printing its time.
