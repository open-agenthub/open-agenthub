// -----------------------------------------------------------------------------
// Open AgentHub Enterprise Edition — Session sharing.
// Part of the Enterprise Edition; NOT covered by the AGPL-3.0 license of the
// open-core. Source-available under the Open AgentHub Enterprise License
// (see ee/LICENSE); a valid subscription is required for production use.
// -----------------------------------------------------------------------------
using AgentHub.Api.Chat.Telegram;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;

namespace AgentHub.Api.Ee.Sharing;

/// <summary>Copies in a person's private chat with the bot. The link to the chat proves who it is.</summary>
public sealed class SharedTelegramChat(TelegramOptions options, TelegramClient telegram, UserDirectory users) : ISharedChat
{
    public string Name => "telegram";
    public bool Enabled => options.CanRun;
    public int MaxLength => 4000;
    public bool OneThread => false;
    public string ReplyHint => TelegramDecisionRelay.ReplyHint;
    public string Encode(string text) => text;
    public Task<string?> OpenAsync(SharedTarget target, CancellationToken ct) => Task.FromResult<string?>(target.Chat);
    public Task<bool> ReachesAsync(SharedTarget target, string? sender, CancellationToken ct) => Task.FromResult(true);

    public Task<string?> SendAsync(SharedTarget target, string text, int? options, string? first, Func<Task<bool>> current, CancellationToken ct)
    {
        var rows = Enumerable.Range(0, options ?? 0)
            .Select(i => new object[] { new { text = $"Option {i + 1}", callback_data = SharedChatRelay.Action + i } }).ToList();
        rows.Add([new { text = "Turn off messages", callback_data = SharedChatRelay.Action + SharedChatRelay.Off }]);
        return telegram.SendMessageAsync(target.Chat, text, null, new { inline_keyboard = rows }, ct, current);
    }

    public Task EditAsync(SharedTarget target, string message, string text, Func<Task<bool>> current, CancellationToken ct) =>
        telegram.EditMessageTextAsync(target.Chat, message, text, null, ct, current);

    public async Task<string?> ProblemAsync(string person, CancellationToken ct) => await users.GetAsync(person, ct) switch
    {
        { TelegramChatId: null } or { TelegramForum: true } or null => "unlinked",
        { TelegramEnabled: false } => "off",
        _ => null
    };

    private static string Data(string? data) =>
        data?.StartsWith(SharedChatRelay.Action, StringComparison.Ordinal) == true ? data[SharedChatRelay.Action.Length..] : "";

    public async Task HandleAsync(SharedChatRelay relay, TelegramUpdate update, DecisionRequestService decisions, CancellationToken ct)
    {
        if (update.PrivateSender != update.ChatId) return;
        var button = update.Kind == TelegramUpdateKind.Callback;
        var notice = (button ? update.MessageId : update.ReplyToMessageId) is not { } message ? null
            : await relay.HandleAsync(this, new(update.ChatId, message, null,
                button ? Data(update.CallbackData) : null, update.Text, update.File is not null), decisions, ct);
        notice ??= SharedChatRelay.Invalid;
        if (update.CallbackId is { } callback)
            await telegram.AnswerCallbackAsync(callback, notice, ct);
        else
            await telegram.SendMessageAsync(update.ChatId, notice, null, null, ct);
    }
}
