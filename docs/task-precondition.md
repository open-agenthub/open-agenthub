# Scheduled task edits

PATCH and both session_update transports accept optional expectedPrompt with prompt.
Compare the original text exactly under the existing per-session Postgres lifecycle lock,
before any part of the edit runs. An absent task compares as the empty string.
This avoids a second revision column and allows unrelated changes without rejecting the edit.
A poll alone leaves a window before Save. A mismatch returns HTTP 409, and callers omitting
expectedPrompt retain unconditional updates. A busy lock can also return 409.
