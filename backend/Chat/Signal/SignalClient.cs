using System.Globalization;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace AgentHub.Api.Chat.Signal;

/// <summary>Thin client for the signal-cli-rest-api service (bbernhard, json-rpc mode).
/// Outbound sends go over REST; the receive WebSocket is owned by the background service —
/// this client only derives the URI. SECURITY: recipient phone numbers are PII — never log
/// them; error bodies are redacted before logging.</summary>
public sealed partial class SignalClient
{
    /// <summary>Anything that looks like an E.164 number inside an error body.</summary>
    [GeneratedRegex(@"\+\d{6,15}")]
    private static partial Regex PhoneNumbers();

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
    public async Task<string?> SendAsync(string recipient, string text, CancellationToken ct)
    {
        if (text.Length > MaxMessageLength)
        {
            _log.LogWarning("Signal send text of {Length} chars exceeds the {Max} limit — truncating", text.Length, MaxMessageLength);
            text = text[..MaxMessageLength];
        }

        var body = new Dictionary<string, object?>
        {
            ["message"] = text,
            ["number"] = _opts.Number,
            ["recipients"] = new[] { recipient },
            ["text_mode"] = "normal"
        };

        try
        {
            var c = _http.CreateClient(HttpClientName);
            using var resp = await c.PostAsJsonAsync($"{_opts.ApiUrl.TrimEnd('/')}/v2/send", body, ct);
            var content = await resp.Content.ReadAsStringAsync(ct);
            if (!resp.IsSuccessStatusCode)
            {
                // Error details help operators, but redact phone numbers (PII) and keep it short.
                var snippet = PhoneNumbers().Replace(content.Length > 200 ? content[..200] : content, "+***");
                _log.LogWarning("Signal send failed: {Status} {Body}", (int)resp.StatusCode, snippet);
                return null;
            }

            using var doc = JsonDocument.Parse(content);
            if (SentTimestamp(doc.RootElement) is { } sent) return sent;
            // The message is out, but replies and reactions to it can no longer be matched.
            _log.LogWarning("Signal sent a message but its answer has no usable timestamp");
            return null;
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "Signal send error");
            return null;
        }
    }

    // signal-cli-rest-api answers with {"timestamp":"1752900000001"} up to 0.100 and with a list of these from 0.101, where
    // one recipient gives one entry. The time is a string in both, while the envelopes it delivers have numbers.
    // TryGetInt64 throws on a string, which made every message look failed.
    private static string? SentTimestamp(JsonElement answer)
    {
        if (answer.ValueKind == JsonValueKind.Array && answer.GetArrayLength() == 1) answer = answer[0];
        if (answer.ValueKind != JsonValueKind.Object || !answer.TryGetProperty("timestamp", out var ts)) return null;
        var text = ts.ValueKind switch { JsonValueKind.String => ts.GetString(), JsonValueKind.Number => ts.GetRawText(), _ => null };
        return long.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out var timestamp)
            ? timestamp.ToString(CultureInfo.InvariantCulture) : null;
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
