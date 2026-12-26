# Usage labels after deletion

The live join loses the title when the session is deleted. Capture the final title in
the usage row in the same transaction, including deletion by background cleanup.
A title copied at report time would miss later renames. A separate tombstone would
also retain titles of sessions without usage. Only the displayed title changes.
Historical rows without a snapshot get a generic label because the title is gone.
