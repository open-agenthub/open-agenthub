# Agent terminal size

The agent has one PTY. Use the minimum width and height across writable clients
currently showing that terminal. Read-only viewers send no sizes. Shell tabs
have independent PTYs. With two people a narrow phone can shorten the desktop
layout. Forcing a minimum of 24 rows hid the prompt on a seven-row phone in
both real CLIs. Cursor positioning writes to screen cells, so the missing rows
were not available in scrollback. See tests/TerminalSizeProof.

Leaving a terminal sends a visibility change. Below 80 columns or 24 rows the
page includes an 80 by 24 fallback for older runtimes. New runtimes use only
the visibility change. A fresh Workspace sends no dimensions.

Keep an adequate grid even after the last visible terminal leaves. A redraw
can repeat the conversation in scrollback. Only a small grid returns to the
startup size of 120 by 32, once, after three seconds without a visible terminal.
This gives a reload time to reconnect. Using the last resize alone left a
hidden phone in control. A page-only fix would miss a lost connection.

The runtime records visibility and dimensions even between processes so the
replacement starts at the right size.
