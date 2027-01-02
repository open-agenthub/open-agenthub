using System.Text.Json;
using System.Text.Json.Serialization;

namespace AgentHub.Api.Services;

/// <summary>
/// What the Workspace shows beyond an entry itself (#1000): its own view, and the entries around it that 1.41
/// did not read.
/// </summary>
public sealed record WorkspaceExtra(
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] WorkspaceView? View = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<WorkspaceExtraEntry>? Before = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<WorkspaceExtraEntry>? After = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? CallId = null);

public sealed record WorkspaceExtraEntry(WorkspaceView View, DateTime? At);

/// <summary>
/// Keeps a conversation in the database in two parts: the entries exactly as 1.41 wrote them, and beside
/// them what only the Workspace needs. Both versions read the same rows during an update, count the
/// same characters against the same bounds and print the same text; a reader's position in it then
/// holds. One row with extra fields was tried: 1.41 ignored the fields and printed the extra rows.
/// </summary>
public static class StoredTranscript
{
    public static (IReadOnlyList<TranscriptEntry> Rows, IReadOnlyList<WorkspaceExtra?> Extras) Split(IReadOnlyList<TranscriptEntry> entries)
    {
        var rows = new List<TranscriptEntry>();
        var extras = new List<WorkspaceExtra?>();
        var waiting = new List<WorkspaceExtraEntry>();
        foreach (var entry in entries)
        {
            if (entry.WorkspaceOnly) { waiting.Add(new(entry.View ?? new(entry.Role, entry.Text), entry.At)); continue; }
            var before = rows.Count == 0 && waiting.Count > 0 ? waiting.ToArray() : null;
            if (rows.Count > 0) Close();
            waiting.Clear();
            rows.Add(entry with { CallId = null });
            extras.Add(entry.View is null && before is null && entry.CallId is null ? null : new(entry.View, before, CallId: entry.CallId));
        }
        if (rows.Count > 0) Close();
        return (rows, extras);

        void Close()
        {
            if (waiting.Count > 0) extras[^1] = (extras[^1] ?? new()) with { After = waiting.ToArray() };
        }
    }

    public static IEnumerable<TranscriptEntry> Join(TranscriptEntry row, WorkspaceExtra? extra)
    {
        foreach (var entry in extra?.Before ?? []) yield return Only(entry, row);
        yield return extra is null ? row : row with { View = extra.View ?? row.View, CallId = extra.CallId ?? row.CallId };
        foreach (var entry in extra?.After ?? []) yield return Only(entry, row);
    }

    public static IReadOnlyList<TranscriptEntry> Join(IReadOnlyList<TranscriptEntry> rows, IReadOnlyList<WorkspaceExtra?>? extras)
        // Another count means the version before changed the rows and dropped the rest. Without it the
        // notes are gone, with it they would stand at the wrong place.
        => extras?.Count == rows.Count ? [.. rows.Zip(extras, Join).SelectMany(entries => entries)] : rows;

    private static TranscriptEntry Only(WorkspaceExtraEntry entry, TranscriptEntry row)
        => new(entry.View.Role, entry.View.Text, entry.At) { View = entry.View, WorkspaceOnly = true, Generation = row.Generation, Agent = row.Agent };
}
