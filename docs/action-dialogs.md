# Confirming an action

Use the browser's modal dialog element with the application's form and
controls. It makes the rest of the page inert and handles Escape. A custom
overlay would need to recreate that keyboard behaviour. Browser prompts
cannot show a colour palette or preserve a failed edit with its error.

The dialog runs the action itself so it can keep the input on failure and
block a second submission until the request finishes. Destructive actions
focus Keep. Closing returns focus to the menu trigger because its item is
hidden by then.

An omitted or null colour in a project patch already means leave it alone.
An explicit clearColor flag removes the marker without changing the meaning
of an older client's rename request. A hub that ignores this flag returns
the unchanged colour, so the dialog can explain that it needs an update.
