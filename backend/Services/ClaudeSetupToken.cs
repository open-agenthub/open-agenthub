using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;
using AgentHub.Api.Models;

namespace AgentHub.Api.Services;

/// <summary>
/// A token from <c>claude setup-token</c> as an account beside the sign-ins (docs/claude-setup-token.md). Its file is
/// <c>{"claudeSetupToken":{"token":"…","expiresAt":"2027-10-18"}}</c> under the same key a sign-in would have. Kind and
/// date are in the file and not in the index: a hub from before this rewrites the index without what it does not know.
/// </summary>
public static partial class ClaudeSetupToken
{
    public const string Kind = "setup-token";
    private const string Mark = "claudeSetupToken";
    /// <summary>One stored token, without its value.</summary>
    public sealed record Info(DateOnly? ExpiresAt, string Fingerprint);

    [GeneratedRegex(@"^sk-ant-oat\d{2}-[A-Za-z0-9_-]{20,400}$")]
    private static partial Regex Shape();

    /// <summary>The file for a token a person pasted. A terminal breaks a long line, so white space inside is dropped.</summary>
    public static byte[] Create(string? token, DateOnly? expiresAt, DateOnly today)
    {
        var value = string.Concat((token ?? "").Where(c => !char.IsWhiteSpace(c)));
        if (value.StartsWith("sk-ant-api", StringComparison.Ordinal))
            throw new ArgumentException("This is an API key, not a setup token. Store it under API keys.");
        if (!Shape().IsMatch(value))
            throw new ArgumentException("This is not a setup token. It starts with sk-ant-oat01-.");
        if (expiresAt < today) throw new ArgumentException("This expiry date has passed.");
        if (expiresAt > today.AddYears(5)) throw new ArgumentException("This expiry date is too far away.");
        return JsonSerializer.SerializeToUtf8Bytes(new Dictionary<string, object>
        {
            [Mark] = expiresAt is { } date
                ? new { token = value, expiresAt = date.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture) }
                : new { token = value }
        });
    }

    /// <summary>Null for anything but exactly one setup token: a file never holds two kinds of login.</summary>
    public static Info? Read(byte[]? file)
    {
        if (Token(file, out var node) is not { } token) return null;
        DateOnly? date = node.TryGetProperty("expiresAt", out var text) && text.ValueKind == JsonValueKind.String
            && DateOnly.TryParseExact(text.GetString(), "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var parsed)
                ? parsed : null;
        return new Info(date, FingerprintOf(token));
    }

    public static bool Is(byte[]? file) => Token(file, out _) is not null;

    /// <summary>The token itself, only to take it out of texts that people read.</summary>
    public static string? ValueToMask(byte[]? file) => Token(file, out _);

    /// <summary>Whether a document carries the mark at all, also beside something else.</summary>
    public static bool HasMark(JsonElement root) => root.ValueKind == JsonValueKind.Object && root.TryGetProperty(Mark, out _);

    /// <summary>What a pod may say about its token without repeating it.</summary>
    public static string FingerprintOf(string token) => ProviderAccountSecret.Sha256(ProviderAccountSecret.Bytes(token));

    /// <summary>The identity of a setup-token account: its own id. Without one, a hub from before this would take the
    /// next sign-in from such a session for the same login and write it over the token.</summary>
    public static ProviderAccountIdentity Identity(string accountId) => new($"{Kind}:{accountId}", null, null);

    private static string? Token(byte[]? file, out JsonElement node)
    {
        node = default;
        if (file is null || file.Length > ProviderCredentialValidator.MaxBytes) return null;
        try
        {
            using var document = JsonDocument.Parse(file);
            var root = document.RootElement;
            if (!HasMark(root) || root.EnumerateObject().Count() != 1) return null;
            node = root.GetProperty(Mark).Clone();
            return node.ValueKind == JsonValueKind.Object && node.TryGetProperty("token", out var token)
                && token.ValueKind == JsonValueKind.String && Shape().IsMatch(token.GetString()!) ? token.GetString() : null;
        }
        catch (JsonException) { return null; }
    }
}
