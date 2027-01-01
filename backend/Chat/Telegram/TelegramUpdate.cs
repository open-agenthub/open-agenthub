using System.Globalization;
using System.Text.Json;

namespace AgentHub.Api.Chat.Telegram;

public sealed record TelegramFile(string Id, string Name, long? Size);

public enum TelegramUpdateKind { Message, Callback }

/// <summary>One parsed Telegram update relevant to us (plain message or permission button callback).
/// Ids are kept as strings — the Bot API uses 64-bit ints that we only pass back verbatim.</summary>
public sealed record TelegramUpdate(
    TelegramUpdateKind Kind, long UpdateId, string ChatId,
    string? ThreadId, string? MessageId, string? Text, string? ReplyToMessageId,
    bool IsForumChat, string? FromUsername, string? CallbackData, string? CallbackId, string? PrivateSender = null, TelegramFile? File = null)
{
    public bool SharedReply { get; init; }

    /// <summary>Parses one element of getUpdates' result[]. Returns null for updates we ignore
    /// (bot echoes, edited messages, messages without text or files, service types, unparseable JSON).</summary>
    public static TelegramUpdate? Parse(string json)
    {
        try
        {
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;
            var updateId = root.TryGetProperty("update_id", out var uid) ? uid.GetInt64() : 0L;

            if (root.TryGetProperty("callback_query", out var cb))
                return ParseCallback(cb, updateId);
            if (root.TryGetProperty("message", out var msg))
                return ParseMessage(msg, updateId);
            return null; // edited_message, channel_post, etc.
        }
        catch (JsonException) { return null; }
    }

    private static TelegramUpdate? ParseCallback(JsonElement cb, long updateId)
    {
        if (!cb.TryGetProperty("id", out var id) || id.GetString() is not { Length: > 0 } callbackId) return null;
        if (!cb.TryGetProperty("data", out var data) || data.GetString() is not { Length: > 0 } callbackData) return null;

        string? chatId = null, messageId = null, sender = null;
        if (cb.TryGetProperty("message", out var msg))
        {
            if (msg.TryGetProperty("chat", out var chat) && chat.TryGetProperty("id", out var cid))
            {
                chatId = AsIdString(cid);
                if (chat.TryGetProperty("type", out var type) && type.GetString() == "private" &&
                    cb.TryGetProperty("from", out var from) && from.TryGetProperty("id", out var user))
                    sender = AsIdString(user);
            }
            if (msg.TryGetProperty("message_id", out var mid))
                messageId = AsIdString(mid);
        }

        return new TelegramUpdate(
            TelegramUpdateKind.Callback, updateId, chatId ?? "",
            ThreadId: null, MessageId: messageId, Text: null, ReplyToMessageId: null,
            IsForumChat: false, FromUsername: Username(cb),
            CallbackData: callbackData, CallbackId: callbackId, PrivateSender: sender);
    }

    private static TelegramUpdate? ParseMessage(JsonElement msg, long updateId)
    {
        if (!msg.TryGetProperty("chat", out var chat) || !chat.TryGetProperty("id", out var cid)) return null;
        if (msg.TryGetProperty("from", out var from) &&
            from.TryGetProperty("is_bot", out var isBot) && isBot.GetBoolean()) return null;
        TelegramFile? file = null;
        if (msg.TryGetProperty("document", out var document))
            file = ParseFile(document, document.TryGetProperty("file_name", out var name) ? name.GetString() : null);
        else if (msg.TryGetProperty("photo", out var photos) && photos.GetArrayLength() > 0)
            file = ParseFile(photos[photos.GetArrayLength() - 1], "photo.jpg");
        var text = msg.TryGetProperty(file is null ? "text" : "caption", out var textEl) ? textEl.GetString() : null;
        if (file is null && string.IsNullOrEmpty(text)) return null;

        var messageId = msg.TryGetProperty("message_id", out var mid) ? AsIdString(mid) : null;
        var threadId = msg.TryGetProperty("message_thread_id", out var tid) ? AsIdString(tid) : null;

        string? replyTo = null;
        if (msg.TryGetProperty("reply_to_message", out var reply) &&
            reply.TryGetProperty("message_id", out var rid))
        {
            replyTo = AsIdString(rid);
            // Forum topics: every message "replies" to the topic-creation service message —
            // that pseudo-reply carries no meaning, so drop it and keep only the thread id.
            if (replyTo == threadId) replyTo = null;
        }

        var isForum = chat.TryGetProperty("is_forum", out var forum) && forum.ValueKind == JsonValueKind.True;

        return new TelegramUpdate(
            TelegramUpdateKind.Message, updateId, AsIdString(cid),
            ThreadId: threadId, MessageId: messageId, Text: text ?? "", ReplyToMessageId: replyTo,
            IsForumChat: isForum, FromUsername: Username(msg),
            CallbackData: null, CallbackId: null,
            PrivateSender: chat.TryGetProperty("type", out var kind) && kind.GetString() == "private"
                && from.ValueKind == JsonValueKind.Object && from.TryGetProperty("id", out var sender)
                ? AsIdString(sender) : null, File: file)
        {
            // Even after receipt cleanup a late reply must not fall through to a pinned session.
            SharedReply = replyTo is not null && reply.TryGetProperty("text", out var original) &&
                original.GetString()?.StartsWith(Ee.Sharing.SharedTelegramRelay.Prefix, StringComparison.Ordinal) == true
        };
    }

    private static TelegramFile? ParseFile(JsonElement item, string? name)
    {
        if (!item.TryGetProperty("file_id", out var id) || id.GetString() is not { Length: > 0 } value) return null;
        return new TelegramFile(value, name ?? "document", item.TryGetProperty("file_size", out var size) ? size.GetInt64() : null);
    }

    private static string? Username(JsonElement parent)
        => parent.TryGetProperty("from", out var from) && from.TryGetProperty("username", out var un)
            ? un.GetString() : null;

    private static string AsIdString(JsonElement number)
        => number.GetInt64().ToString(CultureInfo.InvariantCulture);
}
