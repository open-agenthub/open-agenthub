using System.Text.Json;
using System.Text.Json.Serialization;

namespace AgentHub.Api.Services;

/// <summary>
/// How a conversation's entries are kept in the database after an agent change. The API answer leaves out
/// what only <see cref="NativeTranscript.Render"/> needs; without it here, the plain text of a sealed
/// history became shorter and a caller's position in it skipped the next answer (#1000). A note is
/// written as 1.41 wrote it, role and recorded text, with the new line beside it: a replica of the
/// version before still reads the same text during an update.
/// </summary>
public sealed class StoredTranscriptConverter : JsonConverter<TranscriptEntry>
{
    private sealed record Row(string Role, string Text, DateTime? At, string? Tool)
    {
        public long? Generation { get; init; }
        public string? Agent { get; init; }
        public IReadOnlyList<TranscriptAttachment>? Attachments { get; init; }
        public TranscriptNotice? Notice { get; init; }
        /// <summary>Set when <see cref="Text"/> is the recorded text: the role and the line shown for it.</summary>
        public string? ShownRole { get; init; }
        public string? ShownText { get; init; }
        public bool WorkspaceOnly { get; init; }
    }

    public static readonly JsonSerializerOptions Options = new() { Converters = { new StoredTranscriptConverter() } };

    public override TranscriptEntry? Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
        => JsonSerializer.Deserialize<Row>(ref reader, options) is not { } row ? null
            : new TranscriptEntry(row.ShownRole ?? row.Role, row.ShownText ?? row.Text, row.At, row.Tool)
            {
                Generation = row.Generation, Agent = row.Agent, Attachments = row.Attachments, Notice = row.Notice,
                Recorded = row.ShownText is null ? null : row.Text, WorkspaceOnly = row.WorkspaceOnly
            };

    public override void Write(Utf8JsonWriter writer, TranscriptEntry value, JsonSerializerOptions options)
        => JsonSerializer.Serialize(writer, new Row(value.Recorded is null ? value.Role : "user", value.Recorded ?? value.Text, value.At, value.Tool)
        {
            Generation = value.Generation, Agent = value.Agent, Attachments = value.Attachments, Notice = value.Notice,
            ShownRole = value.Recorded is null ? null : value.Role, ShownText = value.Recorded is null ? null : value.Text,
            WorkspaceOnly = value.WorkspaceOnly
        }, options);
}
