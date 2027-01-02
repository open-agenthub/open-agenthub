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
As in session edits, an empty string clears the field. This keeps older
rename requests working and requires no separate flag.

## Consent

Git connection uses the existing same-tab redirect after the URL request.
Opening a blank tab first would leave an extra window when the request fails.
Dictation starts from the confirming button so recognition still has the
user gesture. Waiting for microphone permission inside the submit handler
would block closing the dialog for as long as that permission is pending.
The voice dialog mounts under the document body to keep its form out of
the message form.
