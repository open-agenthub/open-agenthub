# UI redesign proof (#783)

Screenshots and layout checks of the redesigned pages against the real backend, compared by eye
with the design. Generated images and JSON go to the session's Files, never into the repository.

1. `tests/ComposerStopProof/rig.sh <pod-ip>` brings up Postgres, a real kube-apiserver, this
   branch's backend in OIDC mode, an identity fixture and an HTTPS Vite.
2. Stop its `kubelet-lite.mjs` and run `pods.mjs` instead. It is the same stand-in, but it lets a
   pod be finished or failed.
3. `seed.mjs` creates one session per state through the API and posts the questions with each
   pod's own callback token, as the in-pod tool does.
4. `panes.mjs` opens every pane of one session at 1440, 1024 and 390 px, measures the bar, and fails when
   opening a pane closes the live terminal connection. It needs a live agent
   (`tests/ComposerStopProof/live-agent.sh`).
    `terminal-view.mjs` opens the terminal in the chat's place with a live agent: its area, the size of the agent's
    PTY, the mark on Chat, the draft, the reading position, the focus, *Your shell* and the keys that stay the program's.
5. `shell.mjs` signs in and visits every shell view at 1440 and 390 px in light and dark. It
   reports sideways scrolling, targets under 24 px (mouse) or 44 px (touch), font errors and page
   errors.

6. `inbox.mjs` compares the Inbox at both widths and themes, then answers a question, allows a tool
   call and deletes the old failures by clicking, and reads the result back from the API. It uses
   the seeded questions up, so seed again before the next run.
   `inbox-keys.mjs` reads long questions to their end by keyboard; it brings its own list and answers nothing.
7. `keys.mjs` checks the sidebar with the keyboard only: tab order, focus rings, Escape, reload.
8. `access.mjs` opens rows with Enter and Space, walks the phone drawer's focus and shows a Viewer's
   sidebar. The shared list is a stand-in there, because sharing needs a licence.
9. `new-task.mjs` creates a task and a routine by clicking, compares what the hub stored and deletes
   both.
10. `connections.mjs` stores, replaces and removes a Git token under Settings → Connections and compares it
    with the API, checks that a refused address keeps what was typed, and measures the page. States
    the rig cannot reach (a linked Telegram, a refused sign-in, a failed request) are given answers.
11. `session-keys.mjs` walks the session view with real keys: find behind a covering pane, focus into
   and out of panes, the model picker, the separator, the browser window and a session that ends.
12. `session-states.mjs` measures a filled queue, an approval on a phone, the browser bar, the mark on
    Chat and the line a viewer reads. It needs a pending approval.
13. `phone.mjs` measures the session view at 390, 360 and 320 px with every view and the warning in the
    bar. With touch gestures it then checks the bars while reading, the open keyboard, the browser above
    the chat and a real open question as a sheet (`ASKING`). It answers nothing.
14. `files.mjs` uploads seven files into a session and searches them. It leaves the files there.
15. `bar-toggle.mjs` opens and closes every pane with its own button at 390, 320 and 1440 px, measures that
    Files and an open file take the phone's whole width, and pictures the session list.
16. `files-phone.mjs` refuses a download from the list, measures every button of the Files pane, holds a
    download of a long name in the preview, and goes back from a presented file the search does not match.
17. `secret-card.mjs` asks for secrets with the pod's own code and answers them in the conversation: a
    variable by keyboard, a file with Windows line breaks by paste, a stored one, a refusal. The states that need the most room are hit-tested at 390×480 with the keyboard mark. It then searches
    everything the page sent, received and kept for the values, and tries as someone else.
18. `secret-shared.mjs` answers a request in a shared session: a collaborator enters it, a viewer and the owner
    watch. Then two answers, an answer and a refusal, and a broken connection meet at the hub at once, and the
    session's copy, the owner's store, the record and the agent have to agree. It needs a hub whose licence includes sharing.
19. `drafts.mjs` pastes a picture into a message, looks at another session, New task and two tasks from the guide, and comes back;
    it also leaves a chat before its message is confirmed (the agent is a stand-in), and measures Remove for a finger. It needs
    only the frontend, not the rig.
20. `save-focus.mjs` refuses "Recent progress may not be saved" with Escape and with Enter after Pause, Restart, Update and
    Move, and checks that the focus is on the button that asked. It needs only the frontend, not the rig.
21. `token-conflict.mjs` has another tab store or remove a Git token between the page's last look and its write, in
    Connections and in Credentials. It checks the hub's refusal, the words, that the input stays and that the typed token
    is nowhere else in the page or its storage.
22. `plain-states.mjs` answers for a hub that is down, refuses or sends a proxy's page, and checks what the page says and
    where: the notice while lists do not load, a refused New task beside its button, and the empty states. It needs only
    the frontend, not the rig.
23. `auto-delete.mjs` watches the sidebar while a session's deadline comes near and moves away again, and reads the deadline
    in the tooltip, the session's menu, All sessions and Edit session. It needs only the frontend, not the rig.

The pods run no agent, so a session page shows "Session starting". `SIDE=before` takes the shared
pages from `main` served on the same port.
