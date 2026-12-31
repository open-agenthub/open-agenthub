# Permission prompt proof (#835)

The pinned Claude Code in the real `common/server.js` with the hooks a pod gets, a mock model that
asks for a long Bash command, a stand-in hub, and Chromium over the built frontend.

Setup in a scratch dir `$RIG_HOME`: `npm i @anthropic-ai/claude-code@<pin>` in `clis/`,
`npm i @xterm/headless@5.5.0`, a static proot at `proot/proot`, and, from a branch and a base worktree,

    ./build.sh <worktree>/agent-runtime $RIG_HOME/rt-branch     # and rt-base
    npx vite build --outDir $RIG_HOME/dist                      # in frontend/; and dist-base

Then, with the rootless Chromium library path exported:

    node screens.mjs <hub-down|project-hook|plain> [cols] [rows] [label]   # screen and hook payload only
    node proof.mjs <branch|base|old-pod> [scenario,…]                      # about 15 s, all at once

| Scenario | The hub | Expected on the branch |
|---|---|---|
| `hub-away` | answers 503 throughout, auto-approve on | the CLI asks; the card says that the hub was away and shows the terminal's rows (the command wraps at 80 columns) |
| `short` | as `hub-away`, a command that fits the terminal | tool, description and the command itself |
| `phone-cancel` | as `long`; Page Up and Cancel by touch at 390 px | the request is refused, nothing waits |
| `hook-rows`, `rule-rows` | as `hub-away`; the command prints the CLI's own rows and lines | every row of it on the screen is in the card, and the reason is from the CLI's own rows |
| `values` | as `hub-request`, a call with more than a command | each value in a box of its own |
| `hub-blip` | 503 twice, then the auto-approve answer | nobody is asked; the base asks after one request |
| `project-hook` | allows, but a hook in the project's settings says "ask" | the card says that a hook asks, with its text |
| `hub-request` | files a request, auto-approve off | the approval row shows the command |
| `long` | as `hub-away`, 60 command lines | the terminal's lines, marked as only the end of the request; Page Up reaches the first line, by keyboard in the terminal and by touch in the card |
| `subagent` | as `hub-away`; a subagent asks for the 60 lines, then the main thread | the terminal's lines both times: the visible end does not prove whose command it is |

The browser cases shorten the retry window to nine seconds so they can exercise the fallback dialog.

Screenshots land in `$RIG_HOME/shots`, numbers in `$RIG_HOME/result-*.json`. Fixtures in
`frontend/src/lib/cli-approval-screens.json` are the `screen.json` files of `screens.mjs`, cut above the dialog.
So are the Claude Code ones in `cli-approval-content-screens.json` (`CALLS` with its `calls`, scenario `hub-down`,
`HOOK_ENV='{"AGENTHUB_PERMISSION_RETRY_SECONDS":"2"}'`, 120x50, 45x40 and 120x24). Its Codex screens are the pinned TUI
(`codex --no-daemon`) in the same kind of PTY, 100 columns wide, asked by a mock Responses API for one
`exec_command` with `sandbox_permissions: require_escalated`.

For #891, with the same RIG_HOME, proot, pinned CLI and rt-branch, run
`node tests/PermissionPromptProof/unattended.mjs`. No browser or built frontend is required.
The mock hub drops the first open and first close. A project hook asks for a real approval.
Only after the retry does the test attach and send Escape, then check the matching close.

For the screen checks, capture raw PTY output at 140 columns by 45 rows with the pinned CLI,
a loopback model and disposable data. Keep captures outside the checkout. Run
`node tests/PermissionPromptProof/replay.cjs "$RIG_HOME"/{four,shift,web,queue,history}`.
Each directory contains an events.log with one "HOOK PermissionRequest" per hook, the bytes
before the first key in `before`, and the bytes after the last key in `after`. For two keys,
save the intervening bytes in `middle`. Keep the model waiting for at least seven seconds
after tool results so the turn cannot end the wait. The replay sends no Stop event.

- four uses a Bash command that needs approval and declines with 4.
- shift creates a disposable file and accepts with Shift+Tab.
- web and queue request two pages on example.com with external networking blocked.
  Use 2 once for web and 1 twice for queue.
- history toggles the transcript twice with Ctrl+O during a Bash approval.
