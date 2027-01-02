using AgentHub.Api.Persistence;

namespace AgentHub.Api.Notifications;

public interface INotifier
{
    Task NotifyAsync(SessionRecord s, string eventType, string message, CancellationToken ct = default);
}

/// <summary>Sends a compact JSON payload to an n8n webhook. n8n handles the routing (push, Slack, …).</summary>
public sealed class N8nNotifier : INotifier
{
    private readonly HttpClient _http;
    private readonly string? _webhookUrl;
    private readonly string _frontendOrigin;
    private readonly ILogger<N8nNotifier> _log;

    private readonly AgentHub.Api.Chat.ChatTitles _titles;

    /// <summary>Whoever knows the webhook's address can call it. The client factory writes the path of every request into
    /// the log, so its loggers are left out.</summary>
    public static void Register(IServiceCollection services) => services.AddHttpClient<INotifier, N8nNotifier>().RemoveAllLoggers();

    public N8nNotifier(HttpClient http, IConfiguration cfg, ILogger<N8nNotifier> log, AgentHub.Api.Chat.ChatTitles titles)
    {
        _titles = titles;
        _http = http;
        _webhookUrl = cfg["N8n:WebhookUrl"];
        _frontendOrigin = cfg["FrontendOrigin"] ?? "http://localhost:5173";
        _log = log;
    }

    public async Task NotifyAsync(SessionRecord s, string eventType, string message, CancellationToken ct = default)
    {
        if (string.IsNullOrEmpty(_webhookUrl))
        {
            _log.LogDebug("No n8n webhook configured – skipping notification.");
            return;
        }

        var payload = new
        {
            @event = eventType,           // question | decision | finished | failed
            sessionId = s.Id,
            title = (await _titles.ForChatAsync(s.Owner, s.Title, ct)).Or(s.Id),
            owner = s.Owner,
            mode = s.Mode.ToString(),
            message,
            url = $"{_frontendOrigin}/?session={s.Id}",
            timestamp = DateTime.UtcNow
        };

        try
        {
            using var response = await _http.PostAsJsonAsync(_webhookUrl, payload, ct);
            // Without the factory's log nothing else would show that the webhook is switched off or has moved.
            if (!response.IsSuccessStatusCode) _log.LogWarning("The n8n webhook answered {Status}", (int)response.StatusCode);
        }
        catch (Exception e) { _log.LogWarning(e, "n8n notification failed"); }
    }
}
