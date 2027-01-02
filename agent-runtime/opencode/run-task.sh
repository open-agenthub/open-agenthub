#!/usr/bin/env bash
# Starts an unattended run with its task on standard input, the one way in which OpenCode takes it as it is.
# As an argument, `opencode run` puts a task with a space in quotation marks, escapes those inside it, and crashes
# when an argument is a number: "42", or any number once the task is split at its spaces (#1080, seen in 1.19.6).
# exec keeps OpenCode the program the terminal and its Ctrl+C belong to. A pipe and not a file or a here-document,
# which bash writes to a disk. Never as an argument or in a message, where the log and the process list would have it.
set +x
exec opencode run "$@" < <(printf %s "${AGENTHUB_PROMPT:-}")
