using AgentHub.Api.Services;

namespace AgentHub.Api.Chat;

/// <summary>
/// A session's title as a chat may show it. A type of its own, so that a relay cannot pass the session's
/// title by mistake: the text helpers take nothing else. The default has no text, and people then see the
/// short session id.
/// </summary>
public readonly record struct ChatTitle
{
    private ChatTitle(string? text) => Text = text;
    public string? Text { get; }

    /// <summary>For a text that has been prepared already, with the session's own values.</summary>
    public static ChatTitle Prepared(string? text) => new(text);

    /// <summary>For places that show the title alone.</summary>
    public string Or(string sessionId) => string.IsNullOrWhiteSpace(Text) ? $"#{ChatFormatting.Tag(sessionId)}" : Text;
}

/// <summary>
/// Turns session titles into chat titles. Prepared with the owner's whole store and not with the copies of
/// each session: one read serves a list of sessions, and deleted ones, whose copies are gone. A message is
/// never lost over a title.
/// </summary>
/// <param name="sessions">Asked for late, because the session service needs the approval relays.</param>
public sealed class ChatTitles(Func<ISessionService> sessions)
{
    public async Task<ChatTitle> ForChatAsync(string owner, string? title, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(title)) return default;
        try { return ChatTitle.Prepared((await sessions().OwnerMaskAsync(owner, ct))(title)); }
        catch (Exception) when (!ct.IsCancellationRequested) { return default; }
    }
}
