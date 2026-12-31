# Which Codex turn confirms a provider switch

The Workspace and the replacement worker use the same transcript reader.
Keep the exact comparison with the first real user turn. Searching all turns
or accepting a substring could commit a switch that started on a different
prompt.

Both tested Codex versions (0.167.0 and 0.180.0) write startup context as a
user response item before the positional prompt. Global instructions alone
suffice, even in a repository without project instructions. Adding the built-in
tool list to the global instructions made this common.

Use the ordered native content kinds and matching input parts to distinguish
instructions followed by environment context from typed input. A user can
paste the same heading and tags, so text alone cannot identify that pair.
An unknown kind or an extra user part must remain visible. For old recordings
without kinds, keep only the known single-wrapper compatibility cases.
