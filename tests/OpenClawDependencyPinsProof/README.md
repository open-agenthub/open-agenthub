# OpenClaw dependency pins proof (#727)

Shows what `agent-runtime/openclaw/dependency-pins.json` does to the **published** OpenClaw runtime
image, without docker or root, and that the patched CLI still works.

`prove.sh` exports `agent-runtime-openclaw:<tag>` with `crane`, scans it with `trivy rootfs`
(CRITICAL/HIGH, fixed only — the settings of `build-images.yml` — plus all severities for the
OpenClaw tree), runs the Dockerfile's three pin steps inside the exported filesystem under
`proot -0`, and scans again. It then runs the patched CLI: `--version`, `backup create --verify`
(tar.c / tar.t) and OpenClaw's own archive extraction used by plugin and skill installs
(`extract-proof.mjs`, tar.x): a normal package must extract, an entry that is a symlink must be
refused as before. `sdk-http-proof.mjs` runs one tool call over the MCP SDK's streamable-HTTP
server and client, the only SDK path that loads `@hono/node-server`.

## Run

```bash
# tools in $TOOLS: trivy (aquasecurity releases), crane (go-containerregistry releases),
# proot (https://proot.gitlab.io/proot/bin/proot)
TOOLS=$S/tools tests/OpenClawDependencyPinsProof/prove.sh . $S/pins main
# MCP wiring and an agent turn with the patched tree:
PROOT=$S/tools/proot tests/OpenClawBuiltinMcpProof/run-local.sh . $S/mcp $S/pins/rootfs/usr/local
```

The work directory holds the 1.2 GB image filesystem and the scan JSON; none of it is committed.

## What to look for

- `pins verified` — every installed copy of each pinned package has the pinned version.
- `after` has no CRITICAL, and the only HIGH left in the OpenClaw tree is tar below 8. The other
  HIGH in the image are npm's own bundled tar under `/usr/local/lib/node_modules/npm`, shared with
  every node-based image and not touched by the pins.
- `backup create --verify` succeeds; the archive extraction prints `extracted …` for the package
  and `rejected: TAR_ABORT tar entry is a link` for the symlink archive.

## Web reader

Run `node tests/OpenClawDependencyPinsProof/reader.mjs /path/to/openclaw` on
the installed package before and after the pin. The image proof compares
the six results byte for byte. It uses local HTML so a website update cannot
change the comparison. For a live turn, ask the local CLI to use `web_fetch`
on `https://example.com/` and check for status 200, the readability extractor
and the Example Domain title in the tool result.
