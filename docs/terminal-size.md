# Agent terminal size

The agent has one PTY. Use the minimum width and height across writable clients
currently showing that terminal so all of them can read it. Read-only viewers
still send no sizes. Shell tabs have independent PTYs.

A hidden terminal sends a Workspace hint with 80 columns and 24 rows. Older
runtimes understand the dimensions alone. New runtimes ignore Workspace sizes
while another terminal is visible. After the last terminal leaves, allow three
seconds for a reconnect before returning to the startup size of 120 by 32.
A fresh Workspace uses 80 by 24 as before.

Using the last resize alone left a hidden phone in control. A page-only fix
would miss a lost connection. Resetting on every disconnect would redraw the
prompt during reloads and override other people's visible terminals.
