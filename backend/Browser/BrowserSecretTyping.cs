using System.Net;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.AspNetCore.Mvc;

namespace AgentHub.Api.Browser;

public sealed record BrowserSecretRequest(string? Name);
public sealed record BrowserPageTexts(IReadOnlyList<string>? Texts);
/// <summary>The browser's answer: typed, or why not, and the site the field is on.</summary>
public sealed record BrowserSecretAnswer(bool Typed, string? Refused, string? Site);

/// <summary>
/// Types a secret into the field in use of the session's browser (docs/design/browser-secrets.md). The agent
/// names it; the hub reads the value and sends it to the browser pod together with the sites the owner allows,
/// and the browser checks the site, because only it can tell. The value is in no answer and no log line.
/// </summary>
public static class BrowserSecretApi
{
    public const int MaxTextBytes = 2 * 1024 * 1024;

    public static async Task<IActionResult> RunAsync(ControllerBase controller, SessionRecord session, (string PodIp, string LeaseId)? browser,
        string? name, ISessionService sessions, IBrowserRuntimeClient runtime, ILogger log, CancellationToken ct)
    {
        controller.Response.Headers.CacheControl = "no-store";
        if (string.IsNullOrWhiteSpace(name) || name.Length > SessionSecretStore.MaxNameLength) return controller.BadRequest();
        if (browser is not { } target) return Refused("browser_not_running");
        if (await sessions.BrowserSecretAsync(session, name, ct) is not { } secret) return Refused("browser_secret_unknown");
        try
        {
            var answer = await runtime.TypeSecretAsync(target.PodIp, target.LeaseId, secret, ct);
            // The browser is not trusted with what goes into the log: a site is an origin or nothing.
            var site = answer.Site is { Length: <= 300 } reported && Uri.TryCreate(reported, UriKind.Absolute, out var uri)
                && uri.GetLeftPart(UriPartial.Authority) == reported ? reported : null;
            log.LogInformation("Secret {SecretId} {Outcome} in the browser of session {Id} on {Site}", secret.Id,
                answer.Typed ? "typed" : "not typed", session.Id, site ?? "an unknown site");
            return answer.Typed ? controller.Ok(new { typed = secret.Name, site })
                : Refused(Reasons.GetValueOrDefault(answer.Refused ?? "", "browser_secret_failed"), site);
        }
        catch (HttpRequestException e) when (e.StatusCode == HttpStatusCode.Conflict) { return Refused("browser_field_unclear"); }
        // A browser that was started before this existed answers 404.
        catch (HttpRequestException e) when (e.StatusCode == HttpStatusCode.NotFound) { return Refused("browser_restart_needed"); }
        catch (Exception e) when (e is HttpRequestException or System.Text.Json.JsonException || e is OperationCanceledException && !ct.IsCancellationRequested)
        {
            // Not "failed": the text may be in the field.
            return Refused(Unconfirmed);
        }

        ObjectResult Refused(string code, string? site = null) => controller.Conflict(new { code, site });
    }

    private const string Unconfirmed = "browser_secret_unconfirmed";
    private static readonly IReadOnlyDictionary<string, string> Reasons = new Dictionary<string, string>
    {
        ["site_not_allowed"] = "browser_site_not_allowed", ["not_https"] = "browser_site_not_https",
        ["no_field"] = "browser_no_text_field", ["not_a_password_field"] = "browser_not_a_password_field",
        ["not_editable"] = "browser_field_not_editable", ["too_long"] = "browser_secret_too_long",
        ["unconfirmed"] = Unconfirmed
    };
}
