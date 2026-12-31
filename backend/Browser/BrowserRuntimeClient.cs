using System.Text.Json;
using System.Net.Http.Json;
using AgentHub.Api.Models;

namespace AgentHub.Api.Browser;

public interface IBrowserRuntimeClient
{
    /// <summary>The browser refuses a request that names another lease than its own (409). By the time it arrives another
    /// one can have the address.</summary>
    Task<BrowserDialogState?> DialogAsync(string podIp, string leaseId, BrowserDialogRequest request, CancellationToken ct);

    Task<byte[]> PageAsync(string podIp, string leaseId, JsonElement request, CancellationToken ct)
        => throw new NotSupportedException();

    Task ResizeAsync(
        string podIp, BrowserViewport viewport, CancellationToken ct = default);

    Task PasteAsync(string podIp, string text, CancellationToken ct = default);

    Task<string> CopyAsync(string podIp, bool cut, CancellationToken ct = default);

    /// <summary>True when the page is still open. False asks the caller to reopen it.</summary>
    Task<bool> PrepareTypingAsync(string podIp, string leaseId, CancellationToken ct)
        => throw new NotSupportedException();

    /// <summary>Refused (409) by a browser with another lease, and when it is not clear which field is in use.</summary>
    Task<BrowserSecretAnswer> TypeSecretAsync(string podIp, string leaseId, BrowserSecret secret, CancellationToken ct = default)
        => throw new NotSupportedException();
}

public sealed class BrowserRuntimeClient(HttpClient client) : IBrowserRuntimeClient
{
    private static readonly TimeSpan RequestTimeout = TimeSpan.FromSeconds(5);

    public async Task ResizeAsync(
        string podIp, BrowserViewport viewport, CancellationToken ct = default)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(RequestTimeout);
        using var response = await client.PutAsJsonAsync(Control(podIp, "viewport"), new
        {
            width = viewport.Width,
            height = viewport.Height
        }, timeout.Token);
        response.EnsureSuccessStatusCode();
    }

    public async Task PasteAsync(string podIp, string text, CancellationToken ct = default)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(RequestTimeout);
        using var response = await client.PostAsJsonAsync(
            Control(podIp, "clipboard/paste"), new { text }, timeout.Token);
        response.EnsureSuccessStatusCode();
    }

    public async Task<string> CopyAsync(string podIp, bool cut, CancellationToken ct = default)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(RequestTimeout);
        using var response = await client.PostAsJsonAsync(
            Control(podIp, "clipboard/copy"), new { cut }, timeout.Token);
        response.EnsureSuccessStatusCode();
        var copied = await response.Content.ReadFromJsonAsync<BrowserClipboardText>(timeout.Token);
        return copied?.Text ?? "";
    }

    public async Task<bool> PrepareTypingAsync(string podIp, string leaseId, CancellationToken ct)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(45));
        using var message = new HttpRequestMessage(HttpMethod.Post, Control(podIp, "secret/prepare-v3"));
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

    public async Task<BrowserSecretAnswer> TypeSecretAsync(string podIp, string leaseId, BrowserSecret secret, CancellationToken ct = default)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(RequestTimeout);
        using var message = new HttpRequestMessage(HttpMethod.Post, Control(podIp, "secret/type-v3"))
        {
            Content = JsonContent.Create(new { secret.Name, text = System.Text.Encoding.UTF8.GetString(secret.Value), sites = secret.Sites, anyField = secret.AnyField })
        };
        message.Headers.Add("X-Browser-Lease", leaseId);
        using var response = await client.SendAsync(message, timeout.Token);
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadFromJsonAsync<BrowserSecretAnswer>(timeout.Token) ?? new(false, null, null);
    }

    public async Task<BrowserDialogState?> DialogAsync(string podIp, string leaseId, BrowserDialogRequest request, CancellationToken ct)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(RequestTimeout);
        using var message = new HttpRequestMessage(HttpMethod.Post, Control(podIp, "dialog")) { Content = JsonContent.Create(request) };
        message.Headers.Add("X-Browser-Lease", leaseId);
        using var response = await client.SendAsync(message, timeout.Token);
        response.EnsureSuccessStatusCode();
        return response.StatusCode == System.Net.HttpStatusCode.NoContent ? null :
            await response.Content.ReadFromJsonAsync<BrowserDialogState>(timeout.Token);
    }

    public async Task<byte[]> PageAsync(string podIp, string leaseId, JsonElement request, CancellationToken ct)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        // Navigation alone can wait 30 seconds. Screenshots travel as base64.
        timeout.CancelAfter(TimeSpan.FromSeconds(50));
        using var message = new HttpRequestMessage(HttpMethod.Post, Control(podIp, "page")) { Content = JsonContent.Create(request) };
        message.Headers.Add("X-Browser-Lease", leaseId);
        using var response = await client.SendAsync(message, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
        response.EnsureSuccessStatusCode();
        await response.Content.LoadIntoBufferAsync(32 * 1024 * 1024, timeout.Token);
        return await response.Content.ReadAsByteArrayAsync(timeout.Token);
    }

    private static Uri Control(string podIp, string path) =>
        new UriBuilder(Uri.UriSchemeHttp, podIp, 6081, path).Uri;
}
