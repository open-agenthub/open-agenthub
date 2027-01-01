using System.Text.Json;
using System.Net.Http.Json;

namespace AgentHub.Api.Browser;

public interface IBrowserRuntimeClient
{
    /// <summary>The browser refuses a request that names another lease than its own (409). By the time it arrives another
    /// one can have the address.</summary>
    Task<BrowserDialogState?> DialogAsync(BrowserTarget target, string leaseId, BrowserDialogRequest request, CancellationToken ct);

    Task<byte[]> PageAsync(BrowserTarget target, string leaseId, JsonElement request, CancellationToken ct)
        => throw new NotSupportedException();

    Task ResizeAsync(
        BrowserTarget target, BrowserViewport viewport, CancellationToken ct = default);

    Task PasteAsync(BrowserTarget target, string text, CancellationToken ct = default);

    Task<string> CopyAsync(BrowserTarget target, bool cut, CancellationToken ct = default);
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

    private static HttpRequestMessage Request(BrowserTarget target, HttpMethod method, string path, object body)
    {
        var uri = new UriBuilder(Uri.UriSchemeHttp, target.PodIp, 6081, path).Uri;
        var message = new HttpRequestMessage(method, uri) { Content = JsonContent.Create(body) };
        message.Headers.Add(BrowserTarget.Header, target.ViewerToken);
        return message;
    }
}
