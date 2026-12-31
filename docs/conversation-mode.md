# Conversation mode

Speak, see what was understood, let it be sent, hear the agent's final answer, go on, until the person ends it (#833).
A button in the empty composer starts it; it is there when dictation is configured
(`voice-input.md`).

## One panel in the composer's place

The panel shows one state at a time and always has "End conversation". It is not called Stop: next to "The agent
is working" that reads as stopping the agent, which is a button of its own while a turn runs. Its main button stays the same element while its
words change ("Done speaking", "Send now", "Interrupt and speak"), so the keyboard never loses its place.
Escape stops. The mode lives in the session view, not in a composer: a question sheet takes the composer's
place on a phone, and the mode has to go on under it. A pane that covers the panel pauses it, because then
its way out is covered too.

## Nothing is sent unseen

After a pause the text is shown and sent four seconds later. Any touch, key or focus in the panel ends the
countdown for good; from then on only a button sends. "Send only when I tap" leaves the countdown out, for
people who read or hear the text more slowly. The words take the composer's own way to the agent, with its
queue and its errors, so a message that fails is in the field and not lost.

An approval is never given by voice. It is announced without its command, which can hold anything, and
answered in its row; "Show it" puts the focus on the row and never on a button, so the next Enter answers nothing. While something waits for a
hand, the microphone is closed.

## Input behind one interface

`frontend/src/lib/speech/input.js` describes a source by what the mode needs: `listen()` returns the text
of one utterance and ends at the pause. There are two: the browser's recognition, which finds the pause
itself, and the hub's transcription service, which takes whole recordings, so the page finds it. A
model in the browser (#828) becomes a third. The source is the one the operator configured. If it fails the
mode says so and does not try another, since audio must never move from the operator's service to a
browser vendor.

The pause is found against the quietest moment of the last four seconds. The first version compared with a
running average, passed every made-up test, and ended 24 of 48 recorded sentences before their end:
the average climbed into the speech. With the quietest moment one of 48 ends early, a recording with a
pause of five seconds in it (`tests/ConversationModeProof/pauses.mjs`). Limit: a voice hardly louder than
the noise around it still ends early (33 of 48 at a quarter of the volume); the countdown shows the text
first, and "Discard" starts again.

## The final answer

What the agent wrote after its last tool call, once the turn is over and the text has not changed for a
moment. Text between two calls ("Let me look at the tests") is not read. It comes from what the Workspace
has already: the provider's conversation for Claude, Codex and OpenCode, the event stream in chat mode.
Cursor and OpenClaw report no turns and give only terminal text, where an answer has no beginning and no
end. There the button stays and names the reason.

Lines the CLI adds by itself (a background task that ended, a summary) and messages of other agents are never
read and never count as the person's. The text before one of them ended a turn, so it still counts, and one
that waits at the end does not hide the answer. What was read once is not read again when the agent goes on
by itself.

An answer nobody waits for is read too: a background task ends, and the agent writes "All tests passed" by
itself, which is what somebody on the move wants to hear. It waits for the person, never the other way round.

- Finished, newer than what was read last, and only the newest of several. Nothing from before the mode
  started, nothing after a reload or in another conversation.
- Not while somebody makes a sound, nor while recognised words are not sent. If they are sent, the answer
  stays in the chat and the next one is read.
- After two silent rounds the microphone is off, and the answer is still read; it stays off afterwards. In a
  hidden or covered page it waits for "Continue".
- *Rejected: read whatever is new in the conversation.* A conversation loads late, loads again and can be
  cleared, and each time old answers would have been read aloud. For the same reason "nothing is loaded" is a
  fact of its own and not an empty conversation: a short loss of the connection must neither make old answers
  new nor hide which conversation it was.

A long answer is read for about 45 seconds; "Read on" reads the next part.

## Output only by voices on the device

`speechSynthesis` also lists voices that send the text to their vendor (`localService: false`), and an
answer can quote anything the agent has read. Those voices are never used, not even as a fallback. Without a
voice for the language the panel says so and the mode goes on with text.

The language is chosen once for the whole answer from small words ("der", "nicht", "the", "with"), so
English terms in a German answer do not change the voice. Too short to tell, it is the language the person
speaks. Tables, diagrams and code blocks (fenced or indented) are left out with a short notice; a link is read
as its text. Code in a line is read when it is short; longer than 40 characters it is left out, and so is
anything that looks like a key or a hash, in code or not. That is a help for the ear and no protection:
a short password would be read, and the notice says that everything in an answer is spoken.

## It never hears itself

The microphone is open only while the panel says "Listening", and it is closed before a voice starts. The
price is that talking does not interrupt an answer; the main button does. Relying on the browser's echo
cancellation was rejected: it works on the device's own output in some browsers only, and one missed word
would be sent to an agent.

## Facts decide, not the order of events

Two reviews found nine ways around the rules above: a silent retry in a hidden tab, words sent under an
approval, half a sentence sent after an error, a pause forgotten because the page was shown again before a
late result came. Each place had decided for itself what comes next, from what had happened last.

Now `mayListen()` answers one question from facts alone: on, allowed, visible, not covered, nothing asked, not
paused. "Paused" is a latch that hiding or covering the page sets, however briefly, and only "Continue" takes
back, also when a question comes and goes in between. After every change the microphone is closed at once if
the answer is no, in every state. One function alone opens it, one alone sends, one alone decides what
follows, from those facts and from what is still owed: words not sent, an answer not read, an answer not
here yet. Words on the screen are dropped only by "Discard". After an interruption, an error or the 45 second
limit they wait for a tap; when the mode ends they are in the message field, added to what is there.

`conversation.random.test.js` runs random orders of events over the real input sources and checks after every
step: no open microphone that may not be, nothing sent by itself after an interruption, nothing sent twice or
back in the field after sending, no voice for a page nobody sees. A table of states and events had missed what
only a third event brings out.

## Interruptions

- A page in the background neither listens nor speaks nor sends, whatever the state. Coming back, a tap goes
  on where it was, also with an answer that arrived meanwhile.
- Two rounds without speech close the microphone.
- The tab that started last has the conversation; the other one ends its own and says why.
- The screen is kept on where the browser allows it.
- A refused microphone ends the mode with the reason, a lost one pauses it.

## Not in the first stage

Interrupting by talking, answering questions by voice, a model for speech in the browser (in or out),
Cursor and OpenClaw, shared links.
