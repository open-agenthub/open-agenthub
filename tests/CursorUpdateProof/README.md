# Updates of the Cursor CLI inside a session

```sh
CURSOR_CLI=/path/to/agent node tests/CursorUpdateProof/check.cjs
```

The real CLI starts its interface against a stand-in on this machine, which counts how often it is asked for a newer version. It must not ask
with our configuration, whether the driver starts it or a person types `agent`. The control without both settings must ask; if it does
not, the other cases say nothing. No account is needed and nothing is installed. Install the dependencies in `agent-runtime/session-agent` first.

It takes about a minute. Result with 2026.12.29-c9d2c23: all four cases as expected.
