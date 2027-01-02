using System.Globalization;
using System.Net.Http.Json;
using System.Text.Json;

namespace AgentHub.Api.Chat.Telegram;

/// <summary>Thin Telegram Bot API client (outbound messages + long-poll getUpdates).
/// SECURITY: the bot token is part of every request URL — never log URLs, only method names.</summary>
public sealed class TelegramClient
{
    /// <summary>Telegram caps forum topic names at 128 characters.</summary>
    private const int MaxTopicNameLength = 128;

    /// <summary>Telegram caps message text at 4096 characters.</summary>
    private const int MaxMessageLength = 4096;

    private readonly IHttpClientFactory _http;
    private readonly TelegramOptions _opts;
    private readonly ILogger<TelegramClient> _log;
    private string? _botUsername;

    public TelegramClient(IHttpClientFactory http, TelegramOptions opts, ILogger<TelegramClient> log)
    { _http = http; _opts = opts; _log = log; }

    public async Task<ChatFile> ResolveFileAsync(TelegramFile file, CancellationToken ct)
    {
        using var client = _http.CreateClient(ChatFiles.ClientName);
        using var response = await client.PostAsJsonAsync(Url("getFile"), new { file_id = file.Id }, ct);
        if (response.StatusCode == System.Net.HttpStatusCode.BadRequest &&
            (await response.Content.ReadAsStringAsync(ct)).Contains("too big", StringComparison.OrdinalIgnoreCase))
            throw new Files.SessionFileException("file_too_large");
        response.EnsureSuccessStatusCode();
        using var doc = JsonDocument.Parse(await response.Content.ReadAsStringAsync(ct));
        var result = doc.RootElement.GetProperty("result");
        var path = result.GetProperty("file_path").GetString();
        if (string.IsNullOrEmpty(path) || path.Split('/').Any(part => part is "" or "." or ".." ||
            part.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not ('_' or '-' or '.'))))
            throw new InvalidDataException();
        var size = result.TryGetProperty("file_size", out var bytes) ? bytes.GetInt64() : file.Size;
        var url = $"https://api.telegram.org/file/bot{_opts.BotToken}/{path}";
        return new ChatFile(file.Name, size ?? throw new InvalidDataException(),
            token => _http.CreateClient(ChatFiles.ClientName).GetAsync(url, HttpCompletionOption.ResponseHeadersRead, token));
    }

    private string Url(string method) => $"https://api.telegram.org/bot{_opts.BotToken}/{method}";

    /// <summary>How long to wait before a refused message is sent again, or null to give up. Others write to the same
    /// conversation in the pause, so one repetition can be refused as well: another session of the person, or a copy for
    /// them. Their own messages come first. They are repeated as soon as the chat allows, but an agent's hook waits for
    /// them, so not for long: a message asked to wait longer than 30 seconds is tried once after 30, because giving up at
    /// once would lose it for certain. A copy (<paramref name="copy"/>) waits in a queue of its own: longer than asked, and
    /// until the time of its delivery is over. It never comes too early, which could make the chat ask for more.</summary>
    public static TimeSpan? Pause(TimeSpan asked, int attempt, TimeSpan waited, bool copy)
    {
        if (copy) return asked + TimeSpan.FromSeconds(2);
        var pause = asked > MaxPause ? MaxPause : asked;
        return attempt == 0 || (attempt < 3 && waited + pause <= MaxPause) ? pause : null;
    }

    private static readonly TimeSpan MaxPause = TimeSpan.FromSeconds(30);

    /// <summary>POSTs a Bot API method. Returns (doc, null) when ok=true, (null, description) on an API
    /// error and (null, null) on transport/parse errors (both logged). Repeats when the API answers 429 with
    /// parameters.retry_after, as long as <see cref="Pause"/> says so: enough for multi-chunk sends and indicator
    /// edits without a token bucket. <paramref name="current"/> is asked before each attempt and marks a copy.</summary>
    private async Task<(JsonDocument? Doc, string? Error)> PostAsync(string method, object body, CancellationToken ct, Func<Task<bool>>? current = null)
    {
        var waited = TimeSpan.Zero;
        for (var attempt = 0; ; attempt++)
        {
            // A rate-limit pause can span a change to the recipient's settings.
            if (current is not null && !await current()) return (null, null);
            try
            {
                var c = _http.CreateClient(TelegramOptions.HttpClientName);
                using var resp = await c.PostAsJsonAsync(Url(method), body, ct);
                var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(ct));
                if (doc.RootElement.TryGetProperty("ok", out var ok) && ok.GetBoolean()) return (doc, null);

                var description = doc.RootElement.TryGetProperty("description", out var d) ? d.GetString() : null;
                if (doc.RootElement.TryGetProperty("parameters", out var p) &&
                    p.TryGetProperty("retry_after", out var ra) && ra.TryGetInt64(out var retryAfter) &&
                    Pause(TimeSpan.FromSeconds(Math.Clamp(retryAfter, 0, 3600)), attempt, waited, current is not null) is { } delay)
                {
                    doc.Dispose();
                    waited += delay;
                    _log.LogDebug("Telegram {Method} rate-limited, retrying in {Delay}s", method, delay.TotalSeconds);
                    await Task.Delay(delay, ct);
                    continue;
                }

                doc.Dispose();
                _log.LogWarning("Telegram {Method} failed: {Description}", method, description ?? "unknown");
                return (null, description);
            }
            catch (Exception ex) { _log.LogWarning(ex, "Telegram {Method} error", method); return (null, null); }
        }
    }

    /// <summary>Bot API ids are 64-bit ints; convert our string ids back for the wire (verbatim fallback).</summary>
    private static object AsId(string id)
        => long.TryParse(id, NumberStyles.Integer, CultureInfo.InvariantCulture, out var n) ? n : id;

    /// <summary>Sends a plain-text message (no parse_mode — avoids Markdown escaping bugs; emojis carry
    /// the formatting) and returns its message_id, or null on failure.</summary>
    public async Task<string?> SendMessageAsync(string chatId, string text, string? threadId, object? replyMarkup, CancellationToken ct, Func<Task<bool>>? current = null)
    {
        if (text.Length > MaxMessageLength)
        {
            // Callers should split via ChatFormatting; degrade instead of silently getting null.
            _log.LogWarning("Telegram sendMessage text of {Length} chars exceeds the {Max} limit — truncating", text.Length, MaxMessageLength);
            text = text[..MaxMessageLength];
        }

        var body = new Dictionary<string, object?>
        {
            ["chat_id"] = AsId(chatId),
            ["text"] = text,
            ["disable_web_page_preview"] = true
        };
        if (threadId is not null) body["message_thread_id"] = AsId(threadId);
        if (replyMarkup is not null) body["reply_markup"] = replyMarkup;

        using var doc = (await PostAsync("sendMessage", body, ct, current)).Doc;
        if (doc is null) return null;
        return doc.RootElement.TryGetProperty("result", out var result) && result.TryGetProperty("message_id", out var mid)
            ? mid.GetInt64().ToString(CultureInfo.InvariantCulture) : null;
    }

    /// <summary>Replaces a message's text/markup. Returns false ONLY when the message is definitively
    /// gone/uneditable (the WorkingIndicator uses that to stop its loop); transient failures (429,
    /// network, unknown errors) and "not modified" no-ops return true.</summary>
    public async Task<bool> EditMessageTextAsync(string chatId, string messageId, string text, object? replyMarkup, CancellationToken ct, Func<Task<bool>>? current = null)
    {
        var body = new Dictionary<string, object?>
        {
            ["chat_id"] = AsId(chatId),
            ["message_id"] = AsId(messageId),
            ["text"] = text
        };
        if (replyMarkup is not null) body["reply_markup"] = replyMarkup;

        var (doc, error) = await PostAsync("editMessageText", body, ct, current);
        if (doc is not null) { doc.Dispose(); return true; }
        if (error is null) return true; // transport/parse error — transient, keep going

        var e = error.ToLowerInvariant();
        if (e.Contains("message is not modified")) return true; // no-op edit — success
        return !(e.Contains("message to edit not found")
              || e.Contains("message can't be edited")
              || e.Contains("chat not found"));
    }

    /// <summary>Deletes a message — used to remove the transient "working…" status. Log-and-swallow.</summary>
    public async Task DeleteMessageAsync(string chatId, string messageId, CancellationToken ct)
    {
        var body = new Dictionary<string, object?> { ["chat_id"] = AsId(chatId), ["message_id"] = AsId(messageId) };
        using var _ = (await PostAsync("deleteMessage", body, ct)).Doc;
    }

    /// <summary>Creates a forum topic and returns its message_thread_id, or null on failure.</summary>
    public async Task<string?> CreateForumTopicAsync(string chatId, string name, CancellationToken ct)
    {
        if (name.Length > MaxTopicNameLength) name = name[..MaxTopicNameLength];
        var body = new Dictionary<string, object?> { ["chat_id"] = AsId(chatId), ["name"] = name };

        using var doc = (await PostAsync("createForumTopic", body, ct)).Doc;
        if (doc is null) return null;
        return doc.RootElement.TryGetProperty("result", out var result) && result.TryGetProperty("message_thread_id", out var tid)
            ? tid.GetInt64().ToString(CultureInfo.InvariantCulture) : null;
    }

    /// <summary>Acknowledges a button press (stops the client-side spinner). Log-and-swallow.</summary>
    public async Task AnswerCallbackAsync(string callbackId, string? text, CancellationToken ct)
    {
        var body = new Dictionary<string, object?> { ["callback_query_id"] = callbackId };
        if (text is not null) body["text"] = text;
        using var _ = (await PostAsync("answerCallbackQuery", body, ct)).Doc;
    }

    /// <summary>Publishes the bot's command menu (setMyCommands) so clients offer completion for the
    /// supported commands. Best-effort: failures are logged (by PostAsync) and swallowed.</summary>
    public async Task SetMyCommandsAsync(CancellationToken ct)
    {
        var body = new
        {
            commands = new[]
            {
                new { command = "link", description = "Link this chat to your AgentHub account" },
                new { command = "new", description = "Start a new session: /new [+repo] <prompt>" },
                new { command = "repos", description = "List your GitHub/GitLab projects" },
                new { command = "sessions", description = "List sessions in this chat" },
                new { command = "use", description = "Choose the session for plain replies; it stays chosen" },
                new { command = "unpin", description = "Plain replies follow the newest session again" },
                new { command = "status", description = "Show session status" }
            }
        };
        using var _ = (await PostAsync("setMyCommands", body, ct)).Doc;
    }

    /// <summary>Long-polls getUpdates (timeout=50s) and returns the raw JSON of each update plus the next
    /// offset (max(update_id)+1; unchanged when empty or on errors — the caller loops with backoff).</summary>
    public async Task<(long nextOffset, IReadOnlyList<string> updates)> GetUpdatesAsync(long offset, CancellationToken ct)
    {
        try
        {
            var c = _http.CreateClient(TelegramOptions.HttpClientName);
            // The server holds the request for up to 50s (timeout=50). Instead of raising the shared
            // HttpClient.Timeout we bound this request via a linked CTS at 70s (poll timeout + margin),
            // which stays below the factory client's 100s default and never affects other requests.
            using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            cts.CancelAfter(TimeSpan.FromSeconds(70));

            var allowedUpdates = Uri.EscapeDataString("""["message","callback_query"]""");
            var url = Url("getUpdates") + $"?offset={offset.ToString(CultureInfo.InvariantCulture)}&timeout=50&allowed_updates={allowedUpdates}";
            using var resp = await c.GetAsync(url, cts.Token);
            using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(cts.Token));
            var root = doc.RootElement;
            if (!root.TryGetProperty("ok", out var ok) || !ok.GetBoolean())
            {
                _log.LogWarning("Telegram getUpdates failed: {Description}",
                    root.TryGetProperty("description", out var d) ? d.GetString() : "unknown");
                return (offset, Array.Empty<string>());
            }

            var updates = new List<string>();
            var nextOffset = offset;
            foreach (var el in root.GetProperty("result").EnumerateArray())
            {
                updates.Add(el.GetRawText());
                if (el.TryGetProperty("update_id", out var uid))
                    nextOffset = Math.Max(nextOffset, uid.GetInt64() + 1);
            }
            return (nextOffset, updates);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; } // shutdown — let the poll loop end
        catch (Exception ex)
        {
            _log.LogWarning(ex, "Telegram getUpdates error");
            return (offset, Array.Empty<string>());
        }
    }

    /// <summary>Returns the bot's username (getMe), cached after the first success — used for t.me deep links.</summary>
    public async Task<string?> GetBotUsernameAsync(CancellationToken ct)
    {
        if (_botUsername is not null) return _botUsername;

        using var doc = (await PostAsync("getMe", new { }, ct)).Doc;
        if (doc is null) return null;
        if (doc.RootElement.TryGetProperty("result", out var result) &&
            result.TryGetProperty("username", out var un) && un.GetString() is { Length: > 0 } username)
        {
            _botUsername = username;
            return username;
        }
        return null;
    }
}
