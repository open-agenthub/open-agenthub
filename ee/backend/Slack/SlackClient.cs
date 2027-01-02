using AgentHub.Api.Chat.Telegram;
// -----------------------------------------------------------------------------
// Open AgentHub Enterprise Edition — Slack integration.
// Part of the Enterprise Edition; NOT covered by the AGPL-3.0 license of the
// open-core. Source-available under the Open AgentHub Enterprise License
// (see ee/LICENSE); a valid subscription is required for production use.
// -----------------------------------------------------------------------------
using AgentHub.Api.Chat;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;

namespace AgentHub.Api.Ee.Slack;

/// <summary>Thin Slack Web API client (chat.postMessage + Socket Mode connection).</summary>
public sealed class SlackClient : ISlackUserEmails
{
    private readonly IHttpClientFactory _http;
    private readonly SlackOptions _opts;
    private readonly ILogger<SlackClient> _log;

    public SlackClient(IHttpClientFactory http, SlackOptions opts, ILogger<SlackClient> log)
    { _http = http; _opts = opts; _log = log; }

    public async Task<ChatFile> ResolveFileAsync(string id, CancellationToken ct)
    {
        using var client = _http.CreateClient(ChatFiles.ClientName);
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", _opts.BotToken);
        using var response = await client.GetAsync($"https://slack.com/api/files.info?file={Uri.EscapeDataString(id)}", ct);
        response.EnsureSuccessStatusCode();
        using var doc = JsonDocument.Parse(await response.Content.ReadAsStringAsync(ct));
        var file = doc.RootElement.GetProperty("file");
        // Ignore URLs from events. A private download must never forward the bot
        // credential to an external file host or follow a redirect to one.
        if (file.GetProperty("id").GetString() != id ||
            !Uri.TryCreate(file.GetProperty("url_private_download").GetString(), UriKind.Absolute, out var url) ||
            url.Scheme != "https" || url.Host != "files.slack.com" || !url.IsDefaultPort || url.UserInfo.Length != 0)
            throw new InvalidDataException();
        return new ChatFile(file.GetProperty("name").GetString()!, file.GetProperty("size").GetInt64(), async token =>
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, url);
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _opts.BotToken);
            return await _http.CreateClient(ChatFiles.ClientName).SendAsync(request, HttpCompletionOption.ResponseHeadersRead, token);
        });
    }

    private HttpClient Client(string token)
    {
        var c = _http.CreateClient();
        c.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
        return c;
    }

    /// <summary>Posts a message (optionally into a thread) and returns its ts, or null on failure.</summary>
    public async Task<string?> PostMessageAsync(string channel, string text, string? threadTs, CancellationToken ct, Func<Task<bool>>? current = null)
    {
        var body = new Dictionary<string, object?>
        {
            ["channel"] = channel,
            ["text"] = text,
            ["unfurl_links"] = false,
            ["unfurl_media"] = false
        };
        if (threadTs is not null) body["thread_ts"] = threadTs;

        try
        {
            using var resp = await WriteAsync("chat.postMessage", body, current, ct);
            using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(ct));
            var root = doc.RootElement;
            if (root.TryGetProperty("ok", out var ok) && ok.GetBoolean())
                return root.GetProperty("ts").GetString();
            _log.LogWarning("Slack chat.postMessage failed: {Err}", root.TryGetProperty("error", out var e) ? e.GetString() : "unknown");
            return null;
        }
        catch (Exception ex) { _log.LogWarning(ex, "Slack chat.postMessage error"); return null; }
    }

    /// <summary>
    /// Posts a message only <paramref name="user"/> sees (chat.postEphemeral). Used to refuse a
    /// sender in a shared thread: a normal reply would show everyone in the channel who was
    /// turned away, and keeps nothing worth keeping.
    /// </summary>
    public async Task<bool> PostEphemeralAsync(string channel, string user, string text, string? threadTs, CancellationToken ct)
    {
        var c = Client(_opts.BotToken);
        var body = new Dictionary<string, object?> { ["channel"] = channel, ["user"] = user, ["text"] = text };
        if (threadTs is not null) body["thread_ts"] = threadTs;
        try
        {
            using var resp = await c.PostAsJsonAsync("https://slack.com/api/chat.postEphemeral", body, ct);
            using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(ct));
            if (doc.RootElement.TryGetProperty("ok", out var ok) && ok.GetBoolean()) return true;
            _log.LogWarning("Slack chat.postEphemeral failed: {Err}",
                doc.RootElement.TryGetProperty("error", out var e) ? e.GetString() : "unknown");
            return false;
        }
        catch (Exception ex) { _log.LogWarning(ex, "Slack chat.postEphemeral error"); return false; }
    }

    /// <summary>Posts a message with Block Kit blocks (e.g. buttons); returns its ts.</summary>
    public async Task<string?> PostBlocksAsync(string channel, string fallbackText, object blocks, string? threadTs, CancellationToken ct, Func<Task<bool>>? current = null)
    {
        var body = new Dictionary<string, object?>
        {
            ["channel"] = channel, ["text"] = fallbackText, ["blocks"] = blocks, ["unfurl_links"] = false
        };
        if (threadTs is not null) body["thread_ts"] = threadTs;
        try
        {
            using var resp = await WriteAsync("chat.postMessage", body, current, ct);
            using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(ct));
            var root = doc.RootElement;
            if (root.TryGetProperty("ok", out var ok) && ok.GetBoolean()) return root.GetProperty("ts").GetString();
            _log.LogWarning("Slack postMessage(blocks) failed: {Err}", root.TryGetProperty("error", out var e) ? e.GetString() : "unknown");
            return null;
        }
        catch (Exception ex) { _log.LogWarning(ex, "Slack postMessage(blocks) error"); return null; }
    }

    /// <summary>Replaces a message's text/blocks (chat.update); returns whether Slack accepted the edit.</summary>
    public async Task<bool> UpdateMessageAsync(string channel, string ts, string text, object? blocks, CancellationToken ct, Func<Task<bool>>? current = null)
    {
        var body = new Dictionary<string, object?> { ["channel"] = channel, ["ts"] = ts, ["text"] = text, ["blocks"] = blocks ?? Array.Empty<object>() };
        try
        {
            using var resp = await WriteAsync("chat.update", body, current, ct);
            using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(ct));
            var root = doc.RootElement;
            if (root.TryGetProperty("ok", out var ok) && ok.GetBoolean()) return true;
            _log.LogWarning("Slack chat.update failed: {Err}", root.TryGetProperty("error", out var e) ? e.GetString() : "unknown");
            return false;
        }
        catch (Exception ex) { _log.LogWarning(ex, "Slack chat.update error"); return false; }
    }

    /// <summary>Opens a modal for the user who clicked (views.open); the trigger id is valid for three seconds.</summary>
    public async Task<bool> OpenViewAsync(string triggerId, object view, CancellationToken ct)
    {
        var c = Client(_opts.BotToken);
        try
        {
            using var resp = await c.PostAsJsonAsync("https://slack.com/api/views.open", new { trigger_id = triggerId, view }, ct);
            using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(ct));
            if (doc.RootElement.TryGetProperty("ok", out var ok) && ok.GetBoolean()) return true;
            _log.LogWarning("Slack views.open failed: {Err}",
                doc.RootElement.TryGetProperty("error", out var e) ? e.GetString() : "unknown");
            return false;
        }
        // A modal that does not open leaves the request answerable everywhere else; it must not
        // fail the click's handling, but a cancellation still ends it.
        catch (Exception ex) when (ex is HttpRequestException or JsonException or InvalidOperationException
                                       or TaskCanceledException { CancellationToken.IsCancellationRequested: false })
        { _log.LogWarning(ex, "Slack views.open error"); return false; }
    }

    /// <summary>Deletes a message (chat.delete) — used to remove the transient "working…" status.</summary>
    public async Task DeleteMessageAsync(string channel, string ts, CancellationToken ct)
    {
        var c = Client(_opts.BotToken);
        var body = new Dictionary<string, object?> { ["channel"] = channel, ["ts"] = ts };
        try { await c.PostAsJsonAsync("https://slack.com/api/chat.delete", body, ct); }
        catch (Exception ex) { _log.LogWarning(ex, "Slack chat.delete error"); }
    }

    /// <summary>Resolves a user's email to their DM channel id (lookupByEmail → conversations.open).</summary>
    public async Task<string?> OpenImByEmailAsync(string email, CancellationToken ct)
    {
        var c = Client(_opts.BotToken);
        try
        {
            using var lr = await c.GetAsync($"https://slack.com/api/users.lookupByEmail?email={Uri.EscapeDataString(email)}", ct);
            using var ldoc = JsonDocument.Parse(await lr.Content.ReadAsStringAsync(ct));
            if (!ldoc.RootElement.TryGetProperty("ok", out var lok) || !lok.GetBoolean())
            {
                // The address stays out of the log: it is personal data, and the error code alone
                // says whether the user is unknown to the workspace or the token lacks the scope.
                _log.LogInformation("Slack lookupByEmail failed: {Err}",
                    ldoc.RootElement.TryGetProperty("error", out var le) ? le.GetString() : "unknown");
                return null;
            }
            var userId = ldoc.RootElement.GetProperty("user").GetProperty("id").GetString();
            return userId is null ? null : await OpenImAsync(userId, ct);
        }
        catch (Exception ex) { _log.LogWarning(ex, "Slack DM resolution by e-mail failed"); return null; }
    }

    // Slack counts lookups for the whole workspace, and an event of a session with many people makes one for each. It
    // counts messages for each conversation.
    private async Task<HttpResponseMessage> AskAsync(Func<HttpClient, Task<HttpResponseMessage>> ask, bool wait, CancellationToken ct)
    {
        while (true)
        {
            var resp = await ask(Client(_opts.BotToken));
            if (!wait || resp.StatusCode != System.Net.HttpStatusCode.TooManyRequests) return resp;
            var after = After(resp);
            resp.Dispose();
            await Task.Delay(after, ct);
        }
    }

    private static TimeSpan After(HttpResponseMessage resp) =>
        resp.Headers.RetryAfter?.Delta is { } after && after > TimeSpan.FromSeconds(1) ? after : TimeSpan.FromSeconds(1);

    // As in Telegram: a message is repeated once. A copy for somebody else, which brings current, is repeated until ct
    // ends, but later than asked, so that what the person's own sessions write there comes first. Its pause can span a
    // change of the person's access.
    private async Task<HttpResponseMessage> WriteAsync(string method, object body, Func<Task<bool>>? current, CancellationToken ct)
    {
        for (var attempt = 0; ; attempt++)
        {
            var resp = await Client(_opts.BotToken).PostAsJsonAsync("https://slack.com/api/" + method, body, ct);
            if (resp.StatusCode != System.Net.HttpStatusCode.TooManyRequests || (current is null && attempt > 0)) return resp;
            var after = After(resp);
            if (after > TimeSpan.FromSeconds(30)) after = TimeSpan.FromSeconds(30);
            await Task.Delay(current is null ? after : after + TelegramClient.CopyPause, ct);
            if (current is not null && !await current()) return resp;
            resp.Dispose();
        }
    }

    /// <summary>The bot's direct conversation with a person, or null. With <paramref name="wait"/> a refusal for too
    /// many calls is repeated when Slack says so, until <paramref name="ct"/> ends.</summary>
    public async Task<string?> OpenImAsync(string userId, CancellationToken ct, bool wait = false)
    {
        try
        {
            using var resp = await AskAsync(c => c.PostAsJsonAsync("https://slack.com/api/conversations.open", new { users = userId }, ct), wait, ct);
            using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(ct));
            return doc.RootElement.TryGetProperty("ok", out var ok) && ok.GetBoolean()
                ? doc.RootElement.GetProperty("channel").GetProperty("id").GetString() : null;
        }
        catch (Exception ex) when (!ct.IsCancellationRequested) { _log.LogWarning(ex, "Slack conversations.open error"); return null; }
    }

    private string? _team;

    // The workspace the bot is installed in. It belongs to the token, so one answer is enough.
    private async Task<string?> OwnTeamAsync(bool wait, CancellationToken ct)
    {
        if (_team is { } known) return known;
        using var resp = await AskAsync(c => c.PostAsync("https://slack.com/api/auth.test", null, ct), wait, ct);
        using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(ct));
        var root = doc.RootElement;
        if (root.TryGetProperty("ok", out var ok) && ok.GetBoolean() && root.TryGetProperty("team_id", out var id) && id.GetString() is { Length: > 0 } team)
            return _team = team;
        _log.LogWarning("Slack auth.test did not name the workspace: {Err}", root.TryGetProperty("error", out var e) ? e.GetString() : "no team_id");
        return null;
    }

    /// <summary>
    /// The active person with exactly this address. Slack may answer with somebody it does not vouch for: a bot, a
    /// deactivated account, an address not confirmed there, or a member of a foreign workspace.
    /// <paramref name="wait"/> as for <see cref="OpenImAsync"/>.
    /// </summary>
    public async Task<SlackPerson> FindPersonAsync(string email, bool wait, CancellationToken ct)
    {
        try
        {
            using var resp = await AskAsync(c => c.GetAsync($"https://slack.com/api/users.lookupByEmail?email={Uri.EscapeDataString(email)}", ct), wait, ct);
            using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(ct));
            var root = doc.RootElement;
            if (!root.TryGetProperty("ok", out var ok) || !ok.GetBoolean())
            {
                var error = root.TryGetProperty("error", out var e) ? e.GetString() : "unknown";
                if (error == "users_not_found") return new(null);
                _log.LogWarning("Slack lookupByEmail failed: {Err}", error);
                return new(null, Failed: true);
            }
            var user = root.GetProperty("user");
            bool Is(string name, bool value) => user.TryGetProperty(name, out var flag) &&
                flag.ValueKind == (value ? JsonValueKind.True : JsonValueKind.False);
            var same = user.TryGetProperty("profile", out var profile) && profile.TryGetProperty("email", out var found) &&
                string.Equals(found.GetString(), email, StringComparison.OrdinalIgnoreCase);
            if (!same || Is("deleted", true) || Is("is_bot", true) || Is("is_email_confirmed", false)) return new(null);
            // Without is_stranger somebody can still be from another workspace, through a shared channel. So the
            // membership has to be stated, and missing fields count as "no".
            if (await OwnTeamAsync(wait, ct) is not { } team) return new(null, Failed: true);
            var member = user.TryGetProperty("team_id", out var of) && of.GetString() == team ||
                user.TryGetProperty("enterprise_user", out var org) && org.ValueKind == JsonValueKind.Object &&
                org.TryGetProperty("teams", out var teams) && teams.ValueKind == JsonValueKind.Array &&
                teams.EnumerateArray().Any(t => t.ValueKind == JsonValueKind.String && t.GetString() == team);
            return member && !Is("is_stranger", true) ? new(user.GetProperty("id").GetString()) : new(null, Outside: true);
        }
        catch (Exception ex) when (!ct.IsCancellationRequested)
        {
            _log.LogWarning(ex, "Slack lookupByEmail error");
            return new(null, Failed: true);
        }
    }

    /// <summary>The workspace-verified email of a Slack user (users.info), or null.</summary>
    public async Task<string?> GetUserEmailAsync(string userId, CancellationToken ct)
    {
        var c = Client(_opts.BotToken);
        try
        {
            using var resp = await c.GetAsync($"https://slack.com/api/users.info?user={Uri.EscapeDataString(userId)}", ct);
            using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(ct));
            var root = doc.RootElement;
            if (!root.TryGetProperty("ok", out var ok) || !ok.GetBoolean())
            {
                _log.LogInformation("Slack users.info for {User} failed: {Err}", userId,
                    root.TryGetProperty("error", out var e) ? e.GetString() : "unknown");
                return null;
            }
            return root.GetProperty("user").TryGetProperty("profile", out var profile) &&
                   profile.TryGetProperty("email", out var email)
                ? email.GetString()
                : null;
        }
        catch (Exception ex) { _log.LogWarning(ex, "Slack users.info for {User} error", userId); return null; }
    }

    /// <summary>Opens a Socket Mode connection and returns the wss URL to connect to.</summary>
    public async Task<string?> OpenSocketAsync(CancellationToken ct)
    {
        var c = Client(_opts.AppToken);
        using var resp = await c.PostAsync("https://slack.com/api/apps.connections.open", null, ct);
        using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(ct));
        var root = doc.RootElement;
        if (root.TryGetProperty("ok", out var ok) && ok.GetBoolean())
            return root.GetProperty("url").GetString();
        _log.LogWarning("Slack apps.connections.open failed: {Err}", root.TryGetProperty("error", out var e) ? e.GetString() : "unknown");
        return null;
    }
}

/// <summary>Id is null when Slack has no such person, did not answer (Failed), or does not state that they belong to
/// the bot's workspace (Outside).</summary>
public sealed record SlackPerson(string? Id, bool Failed = false, bool Outside = false);
