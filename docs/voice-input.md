# Voice input stays under operator control

By default the composer offers no recorder and the hub accepts no audio.
With a configured endpoint use the browser for capture only. An operator can point
the hub at a private service. Before requesting microphone access, show the user
where the recording goes. A service outside the deployment is an explicit
operator choice. Its retention policy applies.

Without a hub endpoint, an operator can explicitly allow browser speech
recognition. This avoids requiring a transcription server but can forward audio
to the browser vendor. Require a separate notice before first use in a tab.
Never retry failed or invalid hub configuration through browser recognition.
That would defeat an operator’s choice to process audio locally.

Direct calls from the page to a private service would require
exposing service credentials and making an internal endpoint browser-accessible.
Instead the authenticated hub builds a new multipart request to a fixed URL,
without redirects, browser credentials or session identifiers.

Keep the result in the current editable draft. Calling the normal submit path
would also enqueue speech while an agent starts, allowing an unreviewed message
to be delivered later. Discard unfinished recordings and late results when
leaving the composer so they cannot land in another session.

The chart can run that private service itself (`dictation.bundled.enabled`); measurements,
model choice and isolation are in `bundled-speech.md`.

Conversation mode (`conversation-mode.md`) does send speech, after a visible countdown, and only
because the person switched it on for that.

## Capture and recognition can fail independently

A browser can expose a recognizer and grant site access to a working microphone,
yet fail to open the recognizer’s default input. Start with the native prompt
so browsers without track input still work. Only after an audio capture error,
try once with a live site track and the same recognizer service. Opening two
inputs up front adds a permission prompt and risks contention. Retrying after
permission denial would disregard the user’s choice. Stop the track on every
exit and ignore the first recognizer’s trailing end event.

A failed connection can be temporary. Keep network errors retryable and disable
the control when the page policy, missing API or a service refusal prevents
recognition. A browser name or the presence of the API cannot establish that
a remote service is usable. Show the failure in the composer without changing
the processing destination.

Both interactive session types have editable drafts but use different delivery
paths. Share the capture control and button sizing while leaving each composer
in charge of its draft and submit guard. Raw terminal input would bypass review.
