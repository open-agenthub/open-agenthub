# Conversation mode proof (#833)

The built app in real Chromium with a microphone fed from a file, the real `DictationController`
(host of `../VoiceInputProof`) behind a stand-in hub that plays the agent. See `docs/conversation-mode.md`.

```sh
(cd frontend && npm ci && npx vite build)
(cd agent-runtime/session-agent && npm ci --ignore-scripts)
(cd browser-runtime && npm ci --ignore-scripts && npx playwright-core install chromium-headless-shell)
dotnet run --project tests/VoiceInputProof        # in a second terminal
cd tests/ConversationModeProof && node proof.mjs  # [dist] [part of a case's name]
```

Set `SHOTS` to a directory outside the checkout for screenshots at 390 and 1440 px in both themes.

Headless Chromium has no voices. The cases replace the speech engine with one that records the sentences
and the voice it is given, and check that no microphone is open meanwhile; one case uses the browser's own
engine without voices. How a real voice sounds, and phones, need a person.

`node pauses.mjs <directory>` runs the pause detector over real recordings (any format Chromium decodes)
at two volumes and two noise levels and lists those it ends early, with the longest pause they contain.
