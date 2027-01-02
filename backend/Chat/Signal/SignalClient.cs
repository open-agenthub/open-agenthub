using System.Globalization;
using System.Net.Http.Json;
using System.Text.Json;

namespace AgentHub.Api.Chat.Signal;

/// <summary>Thin client for the signal-cli-rest-api service (bbernhard, json-rpc mode).
/// Outbound sends go over REST; the receive WebSocket is owned by the background service —
/// this client only derives the URI. SECURITY: recipient phone numbers are PII — never log
/// them. Send errors use only known reason codes.</summary>
public sealed class SignalClient
{
    /// <summary>Signal handles long messages fine; this just guards against absurd payloads.</summary>
    private const int MaxMessageLength = 60000;

    private const string HttpClientName = "signal";

    /// <summary>The client's own HTTP client. The sender's number is part of a request path. <see cref="Services.OutgoingRequestLog"/>,
    /// the log of every client, leaves the path out.</summary>
    public static void AddHttpClient(IServiceCollection services) => services.AddHttpClient(HttpClientName);

    private readonly IHttpClientFactory _http;
    private readonly SignalOptions _opts;
    private readonly ILogger<SignalClient> _log;

    public SignalClient(IHttpClientFactory http, SignalOptions opts, ILogger<SignalClient> log)
    { _http = http; _opts = opts; _log = log; }

    /// <summary>Sends a plain-text message and returns Signal's sent timestamp (the message's
    /// identifier, e.g. for later quotes/reactions/deletes) as an invariant string, or null on failure.</summary>
    public async Task<string?> SendAsync(string recipient, string text, CancellationToken ct) =>
        (await DeliverAsync(recipient, text, ct)).Timestamp;

    public readonly record struct Delivery(string? Timestamp, string? Failure = null);

    /// <summary>Only a definite network failure of this private recipient permits a second attempt.
    /// The caller must still have permission to send at that point.</summary>
    public async Task<Delivery> DeliverAsync(string recipient, string text, CancellationToken ct, Func<Task<bool>>? current = null)
    {
        if (text.Length > MaxMessageLength) text = text[..MaxMessageLength];
        var body = new { message = text, number = _opts.Number, recipients = new[] { recipient }, text_mode = "normal" };
        try
        {
            using var client = _http.CreateClient(HttpClientName);
            for (var attempt = 0; ; attempt++)
            {
                using var resp = await client.PostAsJsonAsync($"{_opts.ApiUrl.TrimEnd('/')}/v2/send", body, ct);
                if (!resp.IsSuccessStatusCode)
                {
                    _log.LogWarning("Signal send returned HTTP {Status}", (int)resp.StatusCode);
                    return default;
                }
                using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(ct));
                var delivery = ReadDelivery(doc.RootElement, recipient);
                if (delivery.Timestamp is not null) return delivery;
                _log.LogWarning("Signal send did not confirm delivery: {Reason}", delivery.Failure ?? "unconfirmed");
                if (delivery.Failure != "NETWORK_FAILURE" || attempt != 0 || current is null) return delivery;
                await Task.Delay(350, ct);
                if (!await current()) return delivery;
            }
        }
        catch (Exception ex)
        {
            // Even a timeout can follow a successful send. Repeating it could deliver twice.
            _log.LogWarning("Signal send not confirmed ({Error})", ex.GetType().Name);
            return default;
        }
    }

    private static Delivery ReadDelivery(JsonElement answer, string recipient)
    {
        // Up to 0.100 the answer was an object. Newer services keep the timestamp even on failure.
        if (answer.ValueKind == JsonValueKind.Array && answer.GetArrayLength() == 1) answer = answer[0];
        if (answer.ValueKind != JsonValueKind.Object) return default;
        if (answer.TryGetProperty("errors", out var errors) && errors.ValueKind != JsonValueKind.Null)
        {
            if (errors.ValueKind != JsonValueKind.Object || !errors.TryGetProperty("recipients", out var failures)
                || failures.ValueKind != JsonValueKind.Array) return default;
            if (failures.GetArrayLength() != 0)
            {
                if (failures.GetArrayLength() != 1 || failures[0].ValueKind != JsonValueKind.Object) return default;
                var entry = failures[0];
                if (!entry.TryGetProperty("reason", out var reason) || reason.ValueKind != JsonValueKind.String) return default;
                var code = reason.GetString();
                if (code == "NETWORK_FAILURE" && (!recipient.StartsWith('+') ||
                    !entry.TryGetProperty("number", out var number) || !number.ValueEquals(recipient))) return new(null, "other");
                return new(null, code is "NETWORK_FAILURE" or "UNREGISTERED_FAILURE" or "IDENTITY_FAILURE"
                    or "INVALID_PRE_KEY_FAILURE" or "RATE_LIMIT_FAILURE" ? code : "other");
            }
        }
        if (!answer.TryGetProperty("timestamp", out var ts)) return default;
        var text = ts.ValueKind switch { JsonValueKind.String => ts.GetString(), JsonValueKind.Number => ts.GetRawText(), _ => null };
        return long.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out var timestamp)
            ? new(timestamp.ToString(CultureInfo.InvariantCulture)) : default;
    }

    /// <summary>Remote-deletes one of OUR OWN sent messages (identified by its sent timestamp). The route exists from
    /// signal-cli-rest-api 0.95. An older one answers 404, and the message stays. Not through /v2/send: no version
    /// knows a field for it there, so the request asks for a message without text.</summary>
    public async Task<bool> TryDeleteAsync(string recipient, string timestampToDelete, CancellationToken ct)
    {
        if (!long.TryParse(timestampToDelete, NumberStyles.Integer, CultureInfo.InvariantCulture, out var ts))
            return false;

        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Delete,
                $"{_opts.ApiUrl.TrimEnd('/')}/v1/remote-delete/{Uri.EscapeDataString(_opts.Number)}")
            {
                Content = JsonContent.Create(new { recipient, timestamp = ts })
            };
            using var resp = await _http.CreateClient(HttpClientName).SendAsync(request, ct);
            if (!resp.IsSuccessStatusCode)
                _log.LogDebug("Signal did not delete a message ({Status}); the service needs 0.95 or newer for it", (int)resp.StatusCode);
            return resp.IsSuccessStatusCode;
        }
        catch (Exception)
        {
            return false;
        }
    }

    /// <summary>The receive WebSocket URI, ws(s)://{host}/v1/receive/{number}, derived from ApiUrl.
    /// The background service owns the socket lifecycle.</summary>
    public Uri GetReceiveUri()
    {
        var builder = new UriBuilder(_opts.ApiUrl.TrimEnd('/'));
        builder.Scheme = builder.Scheme == "https" ? "wss" : "ws";
        builder.Path = $"/v1/receive/{Uri.EscapeDataString(_opts.Number)}";
        return builder.Uri;
    }
}
