using System.Net;
using System.Reflection;
using System.Text;
using System.Text.Json;
using AgentHub.Api.Browser;
using AgentHub.Api.Controllers;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>Secrets the hub types into the browser (docs/design/browser-secrets.md).</summary>
[Collection("ScheduleClusterRig on Postgres")]
public sealed class BrowserSecretTests
{
    private const string Value = "synthetic value 1";
    private static readonly DateTime Now = new(2026, 12, 31, 12, 0, 0, DateTimeKind.Utc);
    private static readonly string[] Site = ["https://signin.example"];

    private static UpsertSessionSecretRequest Browser(string name = "shop-login", string? value = Value) =>
        new(name, "browser", value, null, Sites: Site);

    // ---- Sites

    [Theory]
    [InlineData("example.com", "https://example.com")]
    [InlineData(" https://Example.COM/login?next=/a#b ", "https://example.com")]
    [InlineData("https://example.com:443", "https://example.com")]
    [InlineData("https://example.com:8443/", "https://example.com:8443")]
    [InlineData("https://b\u00fccher.example", "https://xn--bcher-kva.example")]
    // Cyrillic "а": stored as what it is, not as the site it looks like.
    [InlineData("https://ex\u0430mple.com", "https://xn--exmple-4nf.com")]
    [InlineData("https://[2001:db8::1]:8443", "https://[2001:db8::1]:8443")]
    public void ASite_IsTheOriginTheBrowserReports(string entered, string expected) =>
        Assert.Equal([expected], BrowserSites.Normalize([entered]));

    [Theory]
    [InlineData("http://example.com")]
    [InlineData("*.example.com")]
    [InlineData("https://signin.example@other.example")]
    [InlineData("file:///etc/passwd")]
    [InlineData("javascript://example.com")]
    [InlineData("https://")]
    [InlineData("not a site")]
    public void ASite_ThatASecretMustNotBeBoundTo_IsRefused(string entered) =>
        Assert.Throws<ArgumentException>(() => BrowserSites.Normalize([entered]));

    // ---- Store and delivery

    [Fact]
    public void AStoredSecret_NeedsASite_AndASingleLine()
    {
        Assert.Throws<ArgumentException>(() => SessionSecretStore.Upsert(new Dictionary<string, byte[]>(), Browser() with { Sites = null }, Now));
        Assert.Throws<ArgumentException>(() => SessionSecretStore.Upsert(new Dictionary<string, byte[]>(), Browser() with { Sites = [" "] }, Now));
        Assert.Throws<ArgumentException>(() => SessionSecretStore.Upsert(new Dictionary<string, byte[]>(), Browser(value: "one\ntwo"), Now));
        // Also when a stored file becomes one, which sends no value.
        var data = new Dictionary<string, byte[]>();
        var file = SessionSecretStore.Upsert(data, new("key.pem", "file", "one\ntwo", null), Now);
        Assert.Throws<ArgumentException>(() => SessionSecretStore.Upsert(data, Browser("key.pem", null) with { Id = file.Id }, Now));
    }

    [Fact]
    public void AnUpdate_KeepsTheSitesItDoesNotName_AndAnotherDeliveryDropsThem()
    {
        var data = new Dictionary<string, byte[]>();
        var entry = SessionSecretStore.Upsert(data, Browser() with { AnyField = true }, Now);
        SessionSecretStore.Upsert(data, new("renamed", "browser", null, null, entry.Id), Now);
        var kept = Assert.Single(SessionSecretStore.Read(data));
        Assert.Equal(("renamed", true), (kept.Name, kept.AnyField));
        Assert.Equal(Site, kept.Sites);

        SessionSecretStore.Upsert(data, new("renamed", "file", null, null, entry.Id), Now);
        var file = Assert.Single(SessionSecretStore.Read(data));
        Assert.Null(file.Sites);
        Assert.False(file.AnyField);
    }

    [Fact]
    public void TheSession_GetsNoCopyOfIt()
    {
        var data = new Dictionary<string, byte[]>();
        var browser = SessionSecretStore.Upsert(data, Browser(), Now);
        var env = SessionSecretStore.Upsert(data, new("TOKEN", "env", "value-of-env", null), Now);
        var file = SessionSecretStore.Upsert(data, new("key", "file", "value-of-file", null), Now);

        var copies = SessionSecretDeliveryFactory.Build("s1", "ns", new Dictionary<string, string>(), data, [browser.Id, env.Id, file.Id]);

        Assert.Equal(["TOKEN"], copies.Env.Data.Keys);
        Assert.Equal(["key"], copies.Files.Data.Keys);
        Assert.Equal(["TOKEN"], copies.EnvNames);
        Assert.DoesNotContain(copies.Env.Data.Values.Concat(copies.Files.Data.Values), v => Encoding.UTF8.GetString(v) == Value);
    }

    // A hub from before this reads and writes "index" alone, and drops entries there whose delivery it does not know.
    [Fact]
    public void AnOlderHub_LeavesItAlone()
    {
        var data = new Dictionary<string, byte[]>();
        SessionSecretStore.Upsert(data, new("TOKEN", "env", "value-of-env", null), Now);
        var browser = SessionSecretStore.Upsert(data, Browser(), Now);
        Assert.DoesNotContain("browser", Encoding.UTF8.GetString(data[SessionSecretStore.IndexKey]));

        data[SessionSecretStore.IndexKey] = "[]"u8.ToArray();

        Assert.Equal(browser.Id, Assert.Single(SessionSecretStore.Read(data)).Id);
        Assert.Equal(Value, Encoding.UTF8.GetString(SessionSecretStore.Value(data, browser.Id)!));
        Assert.True(SessionSecretStore.Remove(data, browser.Id));
        Assert.Null(SessionSecretStore.Value(data, browser.Id));
        Assert.DoesNotContain(SessionSecretStore.BrowserIndexKey, data.Keys);
    }

    [Fact]
    public void AnOwnerHandover_TakesTheSitesAlong()
    {
        var source = new Dictionary<string, byte[]>();
        SessionSecretStore.Upsert(source, Browser(), Now);
        var target = new Dictionary<string, byte[]>();
        Assert.Equal((1, 0), SessionSecretStore.MergeFrom(target, source));
        Assert.Equal(Site, Assert.Single(SessionSecretStore.Read(target)).Sites);
    }

    [Fact]
    public void ASecretOfAnotherDelivery_LooksInAListingAsBefore()
    {
        var info = new SessionSecretInfo("id", "TOKEN", "env", null, Now);
        Assert.Equal(["id", "name", "delivery", "description", "updatedAt"],
            JsonDocument.Parse(JsonSerializer.Serialize(info, JsonSerializerOptions.Web)).RootElement.EnumerateObject().Select(p => p.Name));
    }

    // The real session service: what a session may have typed follows its grants, at once and without a copy.
    [Fact]
    public async Task ASession_HasTypedOnlyWhatItWasGiven_AndItsMessagesAreMasked()
    {
        await using var rig = await ScheduleClusterRig.Start();
        rig.Record.Mode = SessionMode.Interactive;
        rig.Record.ProjectId = null;
        rig.LivePod = true;
        var given = await rig.Service.UpsertSessionSecretAsync("owner", Browser());
        var other = await rig.Service.UpsertSessionSecretAsync("owner", Browser("other-login", "synthetic value 2"));
        var file = await rig.Service.UpsertSessionSecretAsync("owner", new("key", "file", "synthetic value 3", null));
        rig.SeedCopies();
        Assert.Null(await rig.Service.BrowserSecretAsync(rig.Record, "shop-login"));

        Assert.False((await rig.Service.GrantSessionSecretAsync("owner", "sid", given.Id)).RestartRequired);
        await rig.Service.GrantSessionSecretAsync("owner", "sid", file.Id);

        var secret = await rig.Service.BrowserSecretAsync(rig.Record, "shop-login");
        Assert.Equal((given.Id, Value), (secret!.Id, Encoding.UTF8.GetString(secret.Value)));
        Assert.Equal(Site, secret.Sites);
        Assert.Null(await rig.Service.BrowserSecretAsync(rig.Record, "other-login"));
        Assert.Null(await rig.Service.BrowserSecretAsync(rig.Record, "SHOP-LOGIN"));
        // Delivered another way, so the owner has bound it to no site.
        Assert.Null(await rig.Service.BrowserSecretAsync(rig.Record, "key"));
        Assert.DoesNotContain(rig.CopyWrites.SelectMany(w => w.Data.Values), v => v == Value);
        // Only what this session has: anything else would tell it that a guess was right.
        Assert.Equal("[secret:shop-login] and synthetic value 2",
            await rig.Service.MaskSessionSecretsAsync("sid", $"{Value} and synthetic value 2"));

        Assert.True(await rig.Service.HasBrowserGrantAsync(rig.Record, "shop-login", default));
        Assert.False(await rig.Service.HasBrowserGrantAsync(rig.Record, "other-login", default));
        var start = await rig.Service.PrepareBrowserAsync(rig.Record, default);
        Assert.True(start.Restricted);
        Assert.Empty(start.Used);
        rig.BrowserUses.Add(other.Id);
        Assert.Empty((await rig.Service.PrepareBrowserAsync(rig.Record, default)).Used);
        rig.BrowserUses.Clear();
        rig.BrowserUses.Add(given.Id);
        await rig.Service.GrantSessionSecretAsync("owner", "sid", other.Id);
        await rig.Service.UpsertSessionSecretAsync("owner", Browser(value: "replacement value") with { Id = given.Id });
        var restored = Assert.Single((await rig.Service.PrepareBrowserAsync(rig.Record, default)).Used);
        Assert.Equal((given.Id, "replacement value"), (restored.Id, Encoding.UTF8.GetString(restored.Value)));

        await rig.Service.UpsertSessionSecretAsync("owner", Browser(value: null) with { Id = given.Id, Sites = ["https://moved.example"] });
        Assert.Equal(["https://moved.example"], (await rig.Service.BrowserSecretAsync(rig.Record, "shop-login"))!.Sites);
        await rig.Service.DeleteSessionSecretAsync("owner", given.Id);
        Assert.Empty((await rig.Service.PrepareBrowserAsync(rig.Record, default)).Used);
        Assert.Null(await rig.Service.BrowserSecretAsync(rig.Record, "shop-login"));
    }

    [PostgreSqlFact]
    public async Task OnPostgres_ARequestKeepsItsWebsite()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        var requests = new PostgresSecretRequestStore(database.Configuration);
        await requests.InitializeAsync();
        await requests.CreateAsync(new() { Id = "one", SessionId = "s", Owner = "o", Name = "shop-login", Delivery = "browser", Site = Site[0] });
        await requests.CreateAsync(new() { Id = "two", SessionId = "s", Owner = "o", Name = "TOKEN", Delivery = "env" });
        Assert.Equal(Site[0], (await requests.GetAsync("one"))!.Site);
        Assert.Null((await requests.GetAsync("two"))!.Site);
    }

    // ---- Typing

    [Fact]
    public async Task TheBrowser_GetsValueAndSites_WithItsLease()
    {
        var handler = new Answer(HttpStatusCode.OK, """{"typed":true,"site":"https://signin.example"}""");
        using var http = new HttpClient(handler);
        var client = new BrowserRuntimeClient(http);

        var answer = await client.TypeSecretAsync(new BrowserTarget("10.0.0.9", System.Security.Cryptography.SHA256.HashData("fixture"u8)), "lease-1", Secret());

        Assert.Equal(new(true, null, "https://signin.example"), answer);
        Assert.Equal("http://10.0.0.9:6081/secret/type-v3", handler.Uri);
        Assert.Equal("lease-1", handler.Lease);
        Assert.Equal("""{"name":"shop-login","text":"synthetic value 1","sites":["https://signin.example"],"anyField":false}""", handler.Body);
    }

    [Theory]
    [InlineData(HttpStatusCode.OK, """{"typed":true,"site":"https://signin.example"}""", 200, null, "https://signin.example")]
    [InlineData(HttpStatusCode.OK, """{"refused":"site_not_allowed","site":"https://other.example"}""", 409, "browser_site_not_allowed", "https://other.example")]
    [InlineData(HttpStatusCode.OK, """{"refused":"not_a_password_field","site":"https://signin.example"}""", 409, "browser_not_a_password_field", "https://signin.example")]
    [InlineData(HttpStatusCode.OK, """{"refused":"unconfirmed","site":"https://signin.example"}""", 409, "browser_secret_unconfirmed", "https://signin.example")]
    // Nothing the browser makes up reaches the agent or the log.
    [InlineData(HttpStatusCode.OK, """{"refused":"synthetic value 1","site":"https://a.example/synthetic value 1"}""", 409, "browser_secret_failed", null)]
    [InlineData(HttpStatusCode.Conflict, "", 409, "browser_field_unclear", null)]
    [InlineData(HttpStatusCode.NotFound, "", 409, "browser_restart_needed", null)]
    [InlineData(HttpStatusCode.InternalServerError, "", 409, "browser_secret_unconfirmed", null)]
    [InlineData(HttpStatusCode.OK, "not json", 409, "browser_secret_unconfirmed", null)]
    public async Task TheAgent_HearsWhatHappened_AndNeverTheValue(HttpStatusCode status, string body, int expected, string? code, string? site)
    {
        var log = new Lines();
        using var http = new HttpClient(new Answer(status, body));
        var result = await RunAsync(new BrowserRuntimeClient(http), log, Secret());

        Assert.Equal(expected, result.StatusCode);
        var json = JsonSerializer.SerializeToElement(result.Value);
        Assert.Equal(code, json.TryGetProperty("code", out var c) ? c.GetString() : null);
        Assert.Equal(site, json.GetProperty("site").GetString());
        Assert.DoesNotContain(Value, json.GetRawText());
        Assert.DoesNotContain(log.Written, line => line.Contains(Value) || line.Contains("shop-login"));
        if (site is not null) Assert.Contains(log.Written, line => line.Contains("id-1"));
    }

    [Theory]
    [InlineData(HttpStatusCode.Accepted, "browser_reopen_page")]
    [InlineData(HttpStatusCode.ServiceUnavailable, "browser_prepare_failed")]
    [InlineData(HttpStatusCode.OK, "browser_prepare_failed")]
    public async Task PrepareBeforeReadingTheRequestedValue(HttpStatusCode status, string reason)
    {
        var handler = new Answer(HttpStatusCode.OK, "{}") { Preparation = status };
        using var http = new HttpClient(handler);
        var result = await RunAsync(new BrowserRuntimeClient(http), new Lines(), Secret(), onRead: () => Assert.Fail("Unexpected read"));
        Assert.Equal(reason, Code(result));
        Assert.Null(handler.Uri);
    }

    [Fact]
    public async Task UseIsRecordedBeforeTheBrowserReceivesTheRequest()
    {
        var handler = new Answer(HttpStatusCode.OK, """{"typed":true}""");
        using var http = new HttpClient(handler);
        bool recorded = false;
        await RunAsync(new BrowserRuntimeClient(http), new Lines(), Secret(), onRecord: () =>
        {
            Assert.Null(handler.Uri);
            recorded = true;
            return true;
        });
        Assert.True(recorded);
        Assert.NotNull(handler.Uri);
    }

    [Fact]
    public async Task AChangedSessionStopsBeforeTyping()
    {
        var handler = new Answer(HttpStatusCode.OK, "{}");
        using var http = new HttpClient(handler);
        var result = await RunAsync(new BrowserRuntimeClient(http), new Lines(), Secret(), onRecord: () => false);
        Assert.Equal("browser_secret_unknown", Code(result));
        Assert.Null(handler.Uri);
    }

    [Fact]
    public async Task AnUnknownName_OrNoBrowser_SendsNothing()
    {
        var handler = new Answer(HttpStatusCode.OK, "{}");
        using var http = new HttpClient(handler);
        var client = new BrowserRuntimeClient(http);

        Assert.Equal("browser_secret_unknown", Code(await RunAsync(client, new Lines(), null)));
        Assert.Equal("browser_not_running", Code(await RunAsync(client, new Lines(), Secret(), running: false)));
        var shortValue = new BrowserSecret("id-1", "shop-login", Site, false, Encoding.UTF8.GetBytes("123456😀"));
        Assert.Equal("browser_secret_too_short", Code(await RunAsync(client, new Lines(), shortValue)));
        Assert.Null(handler.Uri);
    }

    [Fact]
    public void ItsTextForm_NamesNoValue() => Assert.Equal("BrowserSecret id-1", $"{Secret()}");

    [PostgreSqlFact]
    public async Task BrowserUseBelongsToOneSessionOwnerAndSecret()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        await db.AddSessionAsync("alice", "one");
        await db.AddSessionAsync("alice", "two");
        var store = db.Sessions;
        Assert.True(await store.RecordBrowserUseAsync("one", "alice", "first", default));
        Assert.True(await store.RecordBrowserUseAsync("one", "alice", "first", default));
        Assert.False(await store.RecordBrowserUseAsync("one", "bob", "second", default));
        Assert.Equal("first", Assert.Single(await store.BrowserUsesAsync("one", "alice", default)));
        Assert.Empty(await store.BrowserUsesAsync("one", "bob", default));
        Assert.Empty(await store.BrowserUsesAsync("two", "alice", default));
        await store.ForgetBrowserUseAsync("alice", "first", default);
        Assert.Empty(await store.BrowserUsesAsync("one", "alice", default));
        Assert.True(await store.RecordBrowserUseAsync("one", "alice", "first", default));
        await db.ExecuteAsync("UPDATE sessions SET owner='bob' WHERE id='one'");
        Assert.Empty(await store.BrowserUsesAsync("one", "alice", default));
        Assert.False(await store.RecordBrowserUseAsync("one", "alice", "first", default));
        Assert.True(await store.RecordBrowserUseAsync("one", "bob", "second", default));
        await db.ExecuteAsync("DELETE FROM sessions WHERE id='one'");
        Assert.False(await store.RecordBrowserUseAsync("one", "bob", "second", default));
        Assert.Empty(await store.BrowserUsesAsync("one", "bob", default));
    }

    private static BrowserSecret Secret() => new("id-1", "shop-login", Site, false, Encoding.UTF8.GetBytes(Value));
    private static string? Code(ObjectResult result) => JsonSerializer.SerializeToElement(result.Value).GetProperty("code").GetString();

    private static async Task<ObjectResult> RunAsync(IBrowserRuntimeClient runtime, ILogger log, BrowserSecret? secret, bool running = true, Func<bool>? onRecord = null, Action? onRead = null)
    {
        var sessions = DispatchProxy.Create<ISessionService, Sessions>();
        ((Sessions)sessions).Secret = secret;
        ((Sessions)sessions).OnRecord = onRecord;
        ((Sessions)sessions).OnRead = onRead;
        var controller = new SecretsController(sessions) { ControllerContext = new() { HttpContext = new DefaultHttpContext() } };
        return Assert.IsAssignableFrom<ObjectResult>(await BrowserSecretApi.RunAsync(controller,
            new SessionRecord { Id = "session-1", Owner = "alice", CallbackToken = "t" }, running ? (new BrowserTarget("10.0.0.9", System.Security.Cryptography.SHA256.HashData("fixture"u8)), "lease-1") : null, "shop-login", sessions, runtime, log, default));
    }

    public class Sessions : DispatchProxy
    {
        public BrowserSecret? Secret;
        public Func<bool>? OnRecord;
        public Action? OnRead;
        private Task<BrowserSecret?> Read()
        {
            OnRead?.Invoke();
            return Task.FromResult(Secret);
        }
        private Task<bool> Record() => Task.FromResult(OnRecord?.Invoke() ?? true);
        protected override object? Invoke(MethodInfo? method, object?[]? args) => method!.Name == nameof(ISessionService.HasBrowserGrantAsync)
            ? Task.FromResult(Secret is not null) : method.Name == nameof(ISessionService.BrowserSecretAsync)
            ? Read() : method.Name == nameof(ISessionService.RememberBrowserUseAsync)
                ? Record() : throw new NotSupportedException(method.Name);
    }

    private sealed class Lines : ILogger
    {
        public List<string> Written { get; } = [];
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel level) => true;
        public void Log<TState>(LogLevel level, EventId id, TState state, Exception? error, Func<TState, Exception?, string> format) =>
            Written.Add(format(state, error) + error);
    }

    private sealed class Answer(HttpStatusCode status, string body) : HttpMessageHandler
    {
        public string? Uri, Body, Lease;
        public HttpStatusCode Preparation { get; init; } = HttpStatusCode.NoContent;
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            if (request.RequestUri!.AbsolutePath == "/secret/prepare-v3")
            {
                Assert.Null(request.Content);
                Assert.Equal("lease-1", request.Headers.GetValues("X-Browser-Lease").Single());
                return new(Preparation);
            }
            Uri = request.RequestUri.AbsoluteUri;
            Lease = request.Headers.GetValues("X-Browser-Lease").Single();
            Body = await request.Content!.ReadAsStringAsync(ct);
            return new(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
        }
    }
}
