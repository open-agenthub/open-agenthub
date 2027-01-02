using System.Text.Json;
using System.Net.Http.Json;
using AgentHub.Api.Models;

namespace AgentHub.Api.Browser;

public interface IBrowserRuntimeClient
{
    /// <summary>The browser refuses a request that names another lease than its own (409). By the time it arrives another
    /// one can have the address.</summary>
    Task<BrowserDialogState?> DialogAsync(BrowserTarget target, string leaseId, BrowserDialogRequest request, CancellationToken ct);

    Task<UploadReply> UploadAsync(BrowserTarget target, string leaseId, object metadata, HttpContent? bytes, CancellationToken ct)
        => throw new NotSupportedException();

    Task<byte[]> PageAsync(BrowserTarget target, string leaseId, JsonElement request, CancellationToken ct)
        => throw new NotSupportedException();

    Task ResizeAsync(
        BrowserTarget target, BrowserViewport viewport, CancellationToken ct = default);

    Task PasteAsync(BrowserTarget target, string text, CancellationToken ct = default);

    Task<string> CopyAsync(BrowserTarget target, bool cut, CancellationToken ct = default);

    /// <summary>True when the page is still open. False asks the caller to reopen it.</summary>
    Task<bool> PrepareTypingAsync(BrowserTarget target, string leaseId, CancellationToken ct)
        => throw new NotSupportedException();

    /// <summary>Refused (409) by a browser with another lease, and when it is not clear which field is in use.</summary>
    Task<BrowserSecretAnswer> TypeSecretAsync(BrowserTarget target, string leaseId, BrowserSecret secret, CancellationToken ct = default)
        => throw new NotSupportedException();
}

public sealed class BrowserRuntimeClient(HttpClient client) : IBrowserRuntimeClient
{
    private static readonly TimeSpan RequestTimeout = TimeSpan.FromSeconds(5);

    public async Task ResizeAsync(
        BrowserTarget target, BrowserViewport viewport, CancellationToken ct = default)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(RequestTimeout);
        using var message = Request(target, HttpMethod.Put, "viewport", new
        {
            width = viewport.Width,
            height = viewport.Height
        });
        using var response = await client.SendAsync(message, timeout.Token);
        response.EnsureSuccessStatusCode();
    }

    public async Task PasteAsync(BrowserTarget target, string text, CancellationToken ct = default)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(RequestTimeout);
        using var message = Request(target, HttpMethod.Post, "clipboard/paste", new { text });
        using var response = await client.SendAsync(message, timeout.Token);
        response.EnsureSuccessStatusCode();
    }

    public async Task<string> CopyAsync(BrowserTarget target, bool cut, CancellationToken ct = default)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(RequestTimeout);
        using var message = Request(target, HttpMethod.Post, "clipboard/copy", new { cut });
        using var response = await client.SendAsync(message, timeout.Token);
        response.EnsureSuccessStatusCode();
        var copied = await response.Content.ReadFromJsonAsync<BrowserClipboardText>(timeout.Token);
        return copied?.Text ?? "";
    }

    public async Task<bool> PrepareTypingAsync(BrowserTarget target, string leaseId, CancellationToken ct)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(45));
        using var message = Request(target, HttpMethod.Post, "secret/prepare-v3", null);
        message.Headers.Add("X-Browser-Lease", leaseId);
        using var response = await client.SendAsync(message, timeout.Token);
        response.EnsureSuccessStatusCode();
        return response.StatusCode switch
        {
            System.Net.HttpStatusCode.NoContent => true,
            System.Net.HttpStatusCode.Accepted => false,
            _ => throw new HttpRequestException("Unexpected browser preparation response.")
        };
    }

    public async Task<BrowserSecretAnswer> TypeSecretAsync(BrowserTarget target, string leaseId, BrowserSecret secret, CancellationToken ct = default)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(RequestTimeout);
        using var message = Request(target, HttpMethod.Post, "secret/type-v3",
            new { secret.Name, text = System.Text.Encoding.UTF8.GetString(secret.Value), sites = secret.Sites, anyField = secret.AnyField });
        message.Headers.Add("X-Browser-Lease", leaseId);
        using var response = await client.SendAsync(message, timeout.Token);
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadFromJsonAsync<BrowserSecretAnswer>(timeout.Token) ?? new(false, null, null);
    }

    public async Task<BrowserDialogState?> DialogAsync(BrowserTarget target, string leaseId, BrowserDialogRequest request, CancellationToken ct)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(RequestTimeout);
        using var message = Request(target, HttpMethod.Post, "dialog", request);
        message.Headers.Add("X-Browser-Lease", leaseId);
        using var response = await client.SendAsync(message, timeout.Token);
        response.EnsureSuccessStatusCode();
        return response.StatusCode == System.Net.HttpStatusCode.NoContent ? null :
            await response.Content.ReadFromJsonAsync<BrowserDialogState>(timeout.Token);
    }

    public async Task<byte[]> PageAsync(BrowserTarget target, string leaseId, JsonElement request, CancellationToken ct)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        // Navigation alone can wait 30 seconds. Screenshots travel as base64.
        timeout.CancelAfter(TimeSpan.FromSeconds(50));
        using var message = Request(target, HttpMethod.Post, "page", request);
        message.Headers.Add("X-Browser-Lease", leaseId);
        using var response = await client.SendAsync(message, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
        response.EnsureSuccessStatusCode();
        await response.Content.LoadIntoBufferAsync(32 * 1024 * 1024, timeout.Token);
        return await response.Content.ReadAsByteArrayAsync(timeout.Token);
    }

    public async Task<UploadReply> UploadAsync(BrowserTarget target, string leaseId, object metadata,
        HttpContent? bytes, CancellationToken ct)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromMinutes(2));
        using var message = Request(target, HttpMethod.Post, bytes is null ? "upload/field" : "upload/file", null);
        message.Headers.Add("X-Browser-Lease", leaseId);
        message.Headers.Add("X-Browser-Upload", Convert.ToBase64String(
            JsonSerializer.SerializeToUtf8Bytes(metadata, JsonSerializerOptions.Web)));
        message.Content = bytes;
        using var response = await client.SendAsync(message, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
        response.EnsureSuccessStatusCode();
        await response.Content.LoadIntoBufferAsync(65536, timeout.Token);
        return await response.Content.ReadFromJsonAsync<UploadReply>(timeout.Token) ?? throw new InvalidDataException();
    }

    private static HttpRequestMessage Request(BrowserTarget target, HttpMethod method, string path, object? body)
    {
        var uri = new UriBuilder(Uri.UriSchemeHttp, target.PodIp, 6081, path).Uri;
        var message = new HttpRequestMessage(method, uri) { Content = body is null ? null : JsonContent.Create(body) };
        message.Headers.Add(BrowserTarget.Header, target.ViewerToken);
        return message;
    }
}
