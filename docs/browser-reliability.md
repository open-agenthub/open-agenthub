# One browser window, an MCP that outlives a failed action, a lease that follows its pod

## One window

The viewer's VNC picture shows the whole X display, and there is no window manager in it, so a
second top-level Chromium window is drawn over the first. Once a second window exists, Chromium
puts every new tab, the agent's included, into whichever window last had focus. Chromium has no
switch or policy that opens popups as tabs.

Pages open windows through `window.open` with features (size, position, `popup`). The supervisor
adds an init script to the default context that keeps only `noopener` and `noreferrer` and drops
every other feature, which makes Chromium open a tab. The opener relationship survives, so a
sign-in popup can still `postMessage` its result back, and the returned reference still reports
`closed`. The script runs in every frame before the page's own scripts. A page can still detect
it, for example by checking whether `window.open` is a proxy.

What still opens a window, such as a shift-click, a CDP `Target.createTarget` with `newWindow`, or a
`window.open` the script never saw, is reopened as a tab of the first window and its own window
closed. The tab loads the URL a second time, as a GET: a form POST's result and the opener are
lost. The alternative was to leave the window, which keeps the problem this fixes. A window in
another browser context (an agent's own `browser.newContext()` over CDP) is left alone, because
it cannot be a tab of the default context. The in-pod browser MCP no longer creates a context of
its own.

## Clipboard targeting needs native tab focus

Since 1.66, playwright-core enables focus emulation on every tab it attaches to, `noDefaults`
or not, and every client that connects later does it again. Emulated, every tab reports focus
and visibility, so the supervisor picked the initial blank tab and a paste vanished (#627). The
agent runtime reached 1.66.1 first (#721); from the moment its browser MCP connected, the
clipboard of a pod went to the wrong tab, while the browser-runtime test, connecting its own
1.65 client as "the agent", stayed green (#740).

The two halves of the emulation behave differently, measured with raw CDP on Chromium 161:
focus belongs to the page, and the last `Emulation.setFocusEmulationEnabled` from any session
wins; visibility is held by the session that turned the emulation on, until that session
detaches. So the supervisor switches focus emulation off on each page right before it reads
which frame has focus, and from then on the page reports the browser's real focus again. Once
is not enough, because the next client to attach turns it back on. Visibility it cannot undo, so
visibility decides nothing.

### Which tab and frame is in use

The browser answers this, not the pages:

1. **The front tab of each window** comes from `/json/list`, which Chromium orders by last
   activation, and `Browser.getWindowForTarget`. Tabs behind it are not asked. A tab filled in over
   CDP keeps reporting focus after it has left the front, so focus alone would find two tabs.
2. **The frame** is read in an isolated world of every frame: the document is the page's, the
   JavaScript objects are not, so scripts of the page do not take part in the answer. The way leads
   from the active element of the top document into the frame it shows, and on from there. The last
   frame on it is the one in use. A frame in another process has a CDP session of its own, and the
   text or shortcut goes to that session.
3. **Between two windows** the focus decides, because the list does not follow a click from one
   window into another. With one window and the focus in the address bar, it is the front tab.
   Its documents then report no focus, but text still goes to the active element, so the same way
   through the frames is followed.

All of it is read a second time right before the text goes in, from a new list of frames. Nothing
happens, and the viewer reads that the paste or copy failed, when:

- the way is not the same in both reads. A frame keeps its id when it loads another document, so the
  loader of every document on the way is compared too;
- a frame on the way cannot be read. That is never taken for "no focus". Other frames may fail,
  because pages contain frames that come, go or stay broken;
- the page has the focus and a frame that is not on the way reports it as well;
- the page has no focus and its active element holds a frame in a closed shadow root, because then
  nothing tells which frame it is;
- four seconds have passed. The hub stops waiting after five and must not report a failure for text
  that still arrives.

Measured with raw X input on Chromium's own window: the list stayed right while the agent connected,
took screenshots, filled in fields and reloaded tabs in the background.

Rejected: falling back to the first visible or first listed tab, which is a guess. Also rejected:
inserting the text from the isolated world in the same step as the check. It would close the last
gap of a few milliseconds, but `execCommand` treats line breaks and rich editors differently from
Chromium's own input.

Rejected: holding playwright-core at 1.65 in both packages and excluding 1.66 from Dependabot
(the #627 approach). The agent runtime already shipped 1.66.1, every later release would need
the same hold, and the supervisor would still depend on a client it does not control. Also
rejected: patching Playwright's bundled client, which every update would undo.

The real clipboard test connects the agent side with the agent runtime's own playwright-core,
so a version the agent runtime moves to is what the test exercises.

## A failed action does not end the browser MCP

The browser MCP is a stdio server inside the agent's pod. When its process ends, the agent CLI
reports every browser tool as "Transport closed" until the session restarts. In Node, an error
that nothing awaits ends the process. The server now logs such an error to stderr (stdout is the
MCP stream), fails the calls in flight and drops its browser connection, so the next call
connects again. The reported transport close was not reproduced with a real browser. This guard
covers the mechanism, and the session-agent test shows the process surviving.

The connection itself is re-established by evidence, not by Playwright's `isConnected()`. A
browser pod that disappears without closing its sockets leaves the WebSocket open with nobody
behind it, and Playwright keeps calling it connected. After a failed action the MCP sends
`Browser.getVersion` with a five-second budget. If that does not answer, the connection is
dropped and the call reports `browser_connection_lost`. `browser_start` reconnects whenever the
backend hands out a different endpoint.

The agent's page is brought to the front before every action. Chromium stops animation frames
in a background tab, and Playwright's check that an element holds still waits on them, so a click
on a background tab timed out every time. A new tab, a popup or the viewer switching tabs put
the agent's page there. The cost is that the viewer's tab switches to the one the agent is
working in, which is also how the viewer sees what the agent does.

## The lease follows its pod

A browser pod runs with `RestartPolicy: Never`. When its browser exits or the pod is evicted, the
pod object stays behind in phase `Failed` or `Succeeded` with no failure code, and its address
answers nothing. The lease used to stay `Running` until someone stopped the browser by hand:
status read only the database, `browser_start` returned the recorded address, and reconcile
handled only pending startups.

The cluster client now reports a pod that has ended or is being deleted as gone. `browser_start`
checks the pod behind a Running lease and replaces it when it is gone, missing or labelled for
another lease. A pod that is alive but not ready is waited for, as a starting pod is. Single-session
status marks such a lease `Failed` with `pod_gone`, and the five-minute reconcile does the same
for the session list, which reads leases in bulk and does not ask the API server per session.
If the API server cannot be reached, a status check keeps the recorded lease, because the session
view and the browser proxy read the same status and should not fail with it.

## Numeric keypad (#755)

A keypad keysym lets the remote display reinterpret a local digit as navigation.
Toggling NumLock on connection would change shared state for other viewers and
would depend on a reliable starting LED state. Instead the viewer sends the
printable character as an ordinary keysym, including the local decimal separator.
Pages receive the character with the ordinary key location. Navigation, Enter and
modified shortcuts stay on the normal keyboard path.

## JavaScript dialogs (#759)

Both automation connections used to answer automatically. A listener in only one
process still races the other. The long-lived supervisor owns the pending queue
even when the agent reconnects. Its dialog events and accept/dismiss calls use
the existing protocol binding for Page.javascriptDialogOpening and
Page.handleJavaScriptDialog. Each answer names one random ID, so a delayed answer
from another viewer cannot accept the next question. The viewer checks once a
second over the authenticated control path. This avoids changing the VNC stream
and permits a newly connected viewer to discover an existing prompt.

An agent action can wait for JavaScript to resume. The MCP returns a pending
notice on the opening event and probes once during slow actions in case the
dialog predates the connection. The action can finish after the answer. Replaying
it could submit a form twice. HTTP authentication uses a separate network
challenge and stays outside this channel to avoid routing credentials through
ordinary prompt text.

The automation library's dialog object omits the initiating frame URL. A
page-scoped protocol listener reads it from the opening event and forgets it on
close. Only the parsed web origin is exposed. Falling back to the top-level
address could attribute a frame's question to a different site, so opaque or
unavailable origins have an explicit unknown label.

## Typing into a field

`browser_type` selects a text field and types into it in one step in the page. Selection, focus and
the order of `input` and `change` are those of Playwright's `fill`, which needs two calls for the
same; `browser-runtime/test/type-real.test.mjs` runs both in Chromium and compares them. When the
field takes no text, the agent gets `browser_text_not_entered` instead of a success. That includes a
page that passes the focus on to another field. When the field is empty or unchanged afterwards, the
answer is `browser_text_unconfirmed`: look first, do not type again blindly. A text cut by
`maxlength` counts as typed, and the answer names the length that was kept.

The one difference is that `execCommand` sends no `beforeinput`. Rich editors
(`contenteditable`) build on that event, so they keep `fill`, and what they hold is then compared
with the text and with what they held before. Only letters and digits count, without regard to case,
because editors change quotes, line breaks and Markdown; a text without any is compared by its
visible characters. In doubt the answer is `browser_text_unconfirmed`. An emoji shown as an image, for
example, cannot be confirmed. Date, colour and range fields also keep `fill`, which sets
their value directly.

Setting `value` and sending the events ourselves was rejected: frameworks that watch the value
setter drop such an event, and undo in the field is lost.

### Pictures of a long page

`browser_screenshot` with `fullPage` returns a long page in parts, one per call (#1204). A part is at most 2000 pixels high,
and the answer says "Part 1 of 5 of the page." `part` asks for another one. A page that fits into one part is as before.

Measured with the pinned versions, a local mock model and a tool that returns a PNG: Claude Code and OpenCode make a picture
smaller until its longer side has 2000 pixels, Codex 2048. Of a page of 1280 x 9000 pixels the model got 284 x 1997, which
nobody can read, and no error. OpenClaw sends every size as it is, and there the limit of a model provider can be hit.
Pictures of 1280 x 1900 arrive unchanged in all four. Cursor was not measured, because it needs an account.

- Two parts overlap by 100 pixels, so that a line cut at the end of one is whole in the next.
- The number of parts is the one of now. Nothing is remembered between two calls, so a page that has grown has more parts,
  and one that loads more while it is scrolled has those that exist at that moment. A part behind the end is an error with
  the number of parts. They are counted just before the picture, so for a page that gets shorter at that moment the number
  can be too high. The next call corrects it.
- A browser that was started before the parts existed sends the whole page for every part. For a part after the first the
  agent then gets an error that says so, instead of a picture that looks like the part.
- An element that stays in place while the page scrolls, such as a header, is in the picture once, where the person's view
  has it.
- The line of text has only the two numbers, nothing of the page.
- An agent that was started before the parts existed does not ask for one, and gets the whole page as before.

- *Rejected: making the picture smaller here.* The programs of the agents do that already, and it is why nobody can read it.
- *Rejected: an error that advises the view.* The agent cannot scroll, so it would only ever see the top.
- *Rejected: all parts in one answer.* A long page would fill the context of the agent without being asked.
- The price: there is no small overview of a long page any more.

### The scrollbar in a picture of the whole page

For a picture beyond the view Chromium lays the page out without its scrollbar. Two things went wrong (#1183): the picture
had the width of the page with the scrollbar, so the last 15 pixels on the right were missing, and the scrollbar did not
come back to the person's view until the window changed its size.

Now the supervisor puts a style sheet on the page that hides the scrollbar, takes the picture or a part of it, and takes
the sheet away again. Both are right then. Each picture has a sheet of its own, so that one which ends late does not take
away the one of the next. If the sheet cannot be put there, the picture is taken without it. A page that does not answer
ends in a timeout after 20 seconds, and the sheet goes as soon as the page answers again.

- *Rejected: `Emulation.setScrollbarsHidden`.* Switching it off after the picture did not bring the scrollbar back.
- *Rejected: changing the size of the window for a moment.* It brings the scrollbar back, but the page and the person
  notice it, and the picture is still cut.
- The price: a page can notice the sheet. It is the same for every page and every picture of the whole page, whether a
  secret was typed or not.

### No picture of a zoomed page

When the person zooms a page (Ctrl and +), Playwright still cuts the picture by the page's own measures. At 150 % the
right and the lower third are missing, in the view, in the whole page and in its parts, and the picture looks complete.
The places for covering secrets would be wrong too. So there is no picture, whether a secret was typed or not, and the
agent is told to ask for a zoom of 100 % or to read the text (`browser_picture_zoomed`). The zoom is read before and
after the picture. If the browser does not say it, there is no picture either (`browser_picture_unchecked`). A zoom in a
style sheet, and another scale of the screen, are not affected.

- *Rejected: a note beside the picture.* A model can overlook it and take the missing part for an empty one.
- *Rejected: setting the zoom back for the picture.* The person would see the page jump.
- *Rejected: refusing only pictures that lose something.* A smaller zoom keeps the whole page, but the rule would be harder
  to explain, and a place in the picture would still not be the one on the screen.

### Where page actions run

The browser supervisor runs page tools against the same visible window as the viewer.
Each tool process keeps its selected tab and references in a separate connection there.
The supervisor retains up to eight connections in order of last use so an abandoned
process does not keep resources forever. A replaced browser or evicted connection
requires a fresh snapshot. The hub chooses the running lease for each request,
including the run identity for a scheduled session.

Returning page data over the existing browser control channel gives one place to
prepare page results. A separate implementation for older images would let snapshot
and typing behaviour drift, so both images build from the same page code.
During an update each call can reach a different hub. Only a missing route
permits direct access for that call. A refusal or a timeout could follow an action
that already ran. Retrying could click twice. References stay on the connection
that issued them. If a click cannot reach that connection, take a fresh snapshot.

The supervisor tracks the tool connection across asynchronous calls. A late
exception closes that connection and fails its pending calls without ending the
browser or the other connections. Only the event category goes to the log.

Chromium listens on loopback port 9223. The supervisor owns the compatibility
listener on 9222 for older sessions and the standalone smoke test. It starts
closed and opens only for an ordinary browser after startup preparation.
The supervisor closes existing connections and replaces the browser with a
fresh profile before using a later grant. See [browser secrets](design/browser-secrets.md).

A navigation waits up to 30 seconds. The hub gives the supervisor 50 seconds and
the tool gives the hub 55 seconds. Page responses are limited to 32 MiB to allow
for base64 screenshots and large snapshots, while other calls retain the 64 KiB
limit. A timeout ends the call without repeating the action.
