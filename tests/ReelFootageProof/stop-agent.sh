#!/bin/bash
# Stops the live agent: killing live-reel.mjs leaves its common/server.js child (and the CLI) holding
# the agent port, and the next agent exits with EADDRINUSE. Matches the executable and the copied
# runtime path, never a pattern this shell's own command line contains.
for p in /proc/[0-9]*; do
  pid=${p#/proc/}; [ "$pid" = "$$" ] && continue
  exe=$(readlink $p/exe 2>/dev/null) || continue
  case "$exe" in */node|*/claude*) ;; *) continue ;; esac
  tr '\0' ' ' < $p/cmdline 2>/dev/null | grep -qE "rig/run/sa/agent-runtime|live-reel\.mjs|/cli/lib/node_modules/@anthropic-ai" && kill $pid 2>/dev/null && echo "stopped $pid"
done
true
