# Usage labels after deletion

The live join loses the title when the session is deleted. Capture the final title in
the usage row in the same transaction, including deletion by background cleanup.
A title copied at report time would miss later renames. A separate tombstone would
also retain titles of sessions without usage. Only the displayed title changes.
Historical rows without a snapshot get a generic label because the title is gone.

## Late telemetry

Use the retained authentication mode and billing label to classify a late cost delta.
The reported cost alone cannot distinguish an API bill from a subscription estimate.
An unknown report keeps the last known label on the row. A live session still uses
its current settings to decide whether to count each new charge. If neither a session
nor a retained billing record exists, the hub cannot infer API spend.
