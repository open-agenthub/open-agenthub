// -----------------------------------------------------------------------------
// Open AgentHub Enterprise Edition — Session sharing.
// Part of the Enterprise Edition; NOT covered by the AGPL-3.0 license of the
// open-core. Source-available under the Open AgentHub Enterprise License
// (see ee/LICENSE); a valid subscription is required for production use.
// -----------------------------------------------------------------------------
using AgentHub.Api.Chat;
using AgentHub.Api.Chat.Signal;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;

namespace AgentHub.Api.Ee.Sharing;

/// <summary>
/// Copies to a person's verified Signal number. The number proves who it is. Signal has no buttons, so everything is
/// done by quoting the copy, and no edits, so what became of a question follows as one short line.
/// SECURITY: phone numbers are PII and must not reach a log.
/// </summary>
public sealed class SharedSignalChat(SignalOptions options, SignalClient signal, UserDirectory users, SignalNotices? notices = null) : ISharedChat
{
    /// <summary>Not "off": that can be the answer to a question, which would then be lost (docs/chat-relay.md).</summary>
    public const string OffCommand = "!off";
    public const string OffHint = "Quote a message of a shared session with " + OffCommand + " to get no more messages of it.";

    public string Name => "signal";
    public bool Enabled => options.CanRun;
    public int MaxLength => 4000;
    public bool OneThread => false;
    public bool Buttons => false;
    public bool Edits => false;
    public string ReplyHint => "↩️ Quote this message to answer in your own words.";
    public string AnswerHint => "Quote this message to answer.";
    public string TurnOffHint => $"Quote a message with {OffCommand} to turn messages off, or use Shared with you.";
    public string Encode(string text) => text;
    public Task<string?> OpenAsync(SharedTarget target, CancellationToken ct) => Task.FromResult<string?>(target.Chat);
    public Task<bool> ReachesAsync(SharedTarget target, string? sender, CancellationToken ct) => Task.FromResult(true);

    public async Task<string?> SendAsync(SharedTarget target, string text, int? options, string? first, Func<Task<bool>> current, CancellationToken ct)
    {
        if (!await current()) return null;
        var started = DateTime.UtcNow;
        var result = await signal.DeliverAsync(target.Chat, text, ct, current);
        if (notices is not null && text != ChatFormatting.PartMissing)
            await notices.RecordAsync(target.Session, target.Owner, target.Recipient, target.Chat, started, result, target.Question);
        return result.Timestamp;
    }

    public async Task<string?> ProblemAsync(string person, CancellationToken ct) => await users.GetAsync(person, ct) switch
    {
        { SignalNumber: null } or { SignalVerified: false } or null => "unverified",
        { SignalEnabled: false } => "off",
        _ => null
    };

    /// <summary>A quote of a copy, from a verified number. False when the quoted message is something else.</summary>
    public async Task<bool> HandleAsync(SharedChatRelay relay, SignalEnvelope message, DecisionRequestService decisions, CancellationToken ct)
    {
        if (message.QuotedTimestamp is not { } quoted) return false;
        var text = message.Text?.Trim() ?? "";
        var off = text.Equals(OffCommand, StringComparison.OrdinalIgnoreCase);
        if (await relay.HandleAsync(this, new(message.Sender, quoted, null, off ? SharedChatRelay.Off : null, text, message.Files), decisions, ct)
            is not { } notice) return false;
        await signal.SendAsync(message.Sender, notice, ct);
        return true;
    }
}
