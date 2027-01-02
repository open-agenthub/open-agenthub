using AgentHub.Api.Persistence;
using Microsoft.Extensions.Configuration;
using System.Net;
using System.Net.Http.Json;
using System.Reflection;
using System.Security.Claims;
using System.Text.Encodings.Web;
using System.Text.Json;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Files;
using AgentHub.Api.Models;
using AgentHub.Api.Services;
using AgentHub.Api.Storage;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>
/// Deleting a file and cancelling an upload over real HTTP: the shipped file controllers, file
/// service, access service and share store, on the real session, share and file tables. Only
/// object storage is in memory, so the test can see which objects are gone.
///
/// The roles come from real shares on purpose. A unit test with a fixed access level proves what
/// the controller does with a level; this proves which level a direct share, a link and no share
/// at all actually resolve to on the delete routes.
/// </summary>
[Collection(SessionFileDeleteHttpCollection.Name)]
public sealed class SessionFileDeleteHttpPostgresTests
{
    [PostgreSqlFact]
    public async Task Sweep_releases_failed_uploads_after_a_day_with_their_content()
    {
        await using var rig = await Rig.StartAsync(maxSessionFiles: 3);
        var old = await rig.UploadAsync("alice", "old.txt");
        var recent = await rig.UploadAsync("alice", "recent.txt");
        var ready = await rig.UploadAsync("alice", "ready.txt");
        var locator = rig.Locator(old);
        await using var db = new Npgsql.NpgsqlConnection(rig.Database.Configuration.GetConnectionString("Postgres"));
        await db.OpenAsync();
        await using var cmd = new Npgsql.NpgsqlCommand("""
            UPDATE session_files SET state = CASE WHEN id = $1 THEN 'Ready' ELSE 'Failed' END,
                created_at = now() - CASE WHEN id = $2 THEN interval '23 hours' ELSE interval '25 hours' END
            WHERE session_id = 's1'
            """, db);
        cmd.Parameters.AddWithValue(ready);
        cmd.Parameters.AddWithValue(recent);
        Assert.Equal(3, await cmd.ExecuteNonQueryAsync());
        var cleanup = new SessionFileCleanup(rig.Registry, rig.Artifacts, DispatchProxy.Create<IAgentFileClient, Unused>(),
            Microsoft.Extensions.Logging.Abstractions.NullLogger<SessionFileCleanup>.Instance);
        var expired = Assert.Single(await rig.Registry.ExpireReservationsAsync(DateTime.UtcNow.AddMinutes(-15)));
        Assert.Equal(old, expired.Id);
        await cleanup.DeleteExpiredAsync(expired, null);
        Assert.False(rig.Artifacts.Objects.ContainsKey(locator));
        Assert.Equal(2, rig.Artifacts.Objects.Count);
        Assert.Equal(SessionFileState.Deleted, (await rig.Registry.GetAsync("s1", old))!.State);
        Assert.Equal(SessionFileState.Failed, (await rig.Registry.GetAsync("s1", recent))!.State);
        Assert.Equal(new[] { "ready.txt" }, await rig.ListAsync("alice"));
        await rig.ReserveAsync("alice", "next.txt");
    }

    [PostgreSqlFact]
    public async Task Listing_can_count_pending_slots_without_showing_their_names()
    {
        await using var rig = await Rig.StartAsync(maxSessionFiles: 5);
        await rig.ReserveAsync("alice", "pending.txt");
        await rig.UploadAsync("alice", "done.txt");
        foreach (var user in new[] { "bob", null })
        {
            var url = user is null ? $"/api/shared/{rig.ViewerLink}/files" : "/api/sessions/s1/files";
            using var response = await rig.Send(user, HttpMethod.Get, url + "?includeUsage=true");
            response.EnsureSuccessStatusCode();
            var value = await response.Content.ReadFromJsonAsync<JsonElement>();
            Assert.Equal(2, value.GetProperty("count").GetInt32());
            Assert.Equal(5, value.GetProperty("limit").GetInt32());
            Assert.Equal(1, value.GetProperty("files").GetArrayLength());
            Assert.DoesNotContain("pending.txt", value.GetRawText());
        }
        Assert.Equal(new[] { "done.txt" }, await rig.ListAsync("alice"));
    }

    [PostgreSqlFact]
    public async Task Agent_batch_releases_only_its_own_slots_and_records_a_shared_receipt()
    {
        await using var rig = await Rig.StartAsync(maxSessionFiles: 2);
        var human = await rig.UploadAsync("alice", "input.txt");
        const string root = "/internal/sessions/s1/files";
        using var reserve = await rig.Send(null, HttpMethod.Post, root + "/reserve",
            new { name = "output.txt", mimeType = "text/plain", size = 5 }, "callback-s1");
        reserve.EnsureSuccessStatusCode();
        var id = (await reserve.Content.ReadFromJsonAsync<InternalReserveFileResponse>())!.File.Id;
        using var put = await rig.Send(null, HttpMethod.Put, $"{root}/{id}/content",
            new ByteArrayContent("hello"u8.ToArray()), "callback-s1");
        put.EnsureSuccessStatusCode();
        using var complete = await rig.Send(null, HttpMethod.Post, $"{root}/{id}/complete", null, "callback-s1");
        complete.EnsureSuccessStatusCode();
        var locator = rig.Locator(id);
        var batch = new { fileIds = new[] { human, id, id } };
        Assert.Equal(HttpStatusCode.Unauthorized, await rig.SendAsync("alice", HttpMethod.Post, root + "/delete", batch));
        using var oversized = await rig.Send(null, HttpMethod.Post, root + "/delete",
            new { fileIds = Enumerable.Repeat(id, 51) }, "callback-s1");
        Assert.Equal(HttpStatusCode.BadRequest, oversized.StatusCode);
        using var answer = await rig.Send(null, HttpMethod.Post, root + "/delete", batch, "callback-s1");
        answer.EnsureSuccessStatusCode();
        var results = (await answer.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("results");
        Assert.Equal(2, results.GetArrayLength());
        Assert.False(results[0].GetProperty("deleted").GetBoolean());
        Assert.True(results[1].GetProperty("deleted").GetBoolean());
        Assert.False(rig.Artifacts.Objects.ContainsKey(locator));
        Assert.Equal(new[] { "input.txt" }, await rig.ListAsync("alice"));
        await rig.UploadAsync("bob", "another.txt");
        foreach (var user in new[] { "alice", "bob", "carol", null })
        {
            var url = user is null ? $"/api/shared/{rig.ViewerLink}/files/deletions" : "/api/sessions/s1/files/deletions";
            using var receipt = await rig.Send(user, HttpMethod.Get, url);
            receipt.EnsureSuccessStatusCode();
            var row = Assert.Single((await receipt.Content.ReadFromJsonAsync<FileDeletion[]>())!);
            Assert.Equal("output.txt", Assert.Single(row.Names));
        }
    }

    [PostgreSqlFact]
    public async Task Owner_and_collaborator_delete_completed_files_and_viewers_cannot()
    {
        await using var rig = await Rig.StartAsync();
        var first = await rig.UploadAsync("alice", "first.txt");
        var second = await rig.UploadAsync("bob", "second.txt");

        Assert.Equal(HttpStatusCode.Forbidden, await rig.DeleteAsync("carol", first));
        Assert.Equal(HttpStatusCode.NotFound, await rig.DeleteAsync("dave", first));
        // The share link routes have no delete at all, for either role a link can carry: no
        // route matches, and the listing below shows nothing went.
        Assert.Equal(HttpStatusCode.NotFound, await rig.SendAsync(null, HttpMethod.Delete,
            $"/api/shared/{rig.ViewerLink}/files/{first}"));
        Assert.Equal(HttpStatusCode.NotFound, await rig.SendAsync(null, HttpMethod.Delete,
            $"/api/shared/{rig.CollaboratorLink}/files/{first}"));
        Assert.Equal(["first.txt", "second.txt"], await rig.ListAsync("carol"));
        Assert.Equal(2, rig.Artifacts.Objects.Count);

        Assert.Equal(HttpStatusCode.NoContent, await rig.DeleteAsync("bob", first));
        Assert.Equal(HttpStatusCode.NoContent, await rig.DeleteAsync("alice", second));

        Assert.Empty(await rig.ListAsync("alice"));
        Assert.Empty(rig.Artifacts.Objects);
        Assert.Equal(SessionFileState.Deleted, (await rig.Registry.GetAsync("s1", first))!.State);
        Assert.Equal(HttpStatusCode.NotFound, await rig.DeleteAsync("alice", first));
    }

    /// <summary>
    /// Without an Enterprise licence shares do not resolve, so the session owner is the only one
    /// left who can delete; a collaborator's share still in the table does not reach the route.
    /// </summary>
    [PostgreSqlFact]
    public async Task Without_a_licence_the_owner_deletes_and_a_shared_collaborator_finds_nothing()
    {
        await using var rig = await Rig.StartAsync(licensed: false);
        var file = await rig.UploadAsync("alice", "owner.txt");
        var other = await rig.UploadAsync("alice", "other.txt");

        Assert.Equal(HttpStatusCode.NotFound, await rig.DeleteAsync("bob", file));
        Assert.Equal(HttpStatusCode.NotFound, await rig.DeleteAsync("carol", file));
        Assert.Equal(HttpStatusCode.NoContent, await rig.DeleteAsync("alice", file));

        Assert.Equal(["other.txt"], await rig.ListAsync("alice"));
        Assert.True(rig.Artifacts.Objects.ContainsKey(rig.Locator(other)));
        Assert.Single(rig.Artifacts.Objects);
    }

    [PostgreSqlFact]
    public async Task Delete_refuses_an_upload_in_flight_and_cancel_refuses_a_completed_file()
    {
        await using var rig = await Rig.StartAsync();
        var pending = await rig.ReserveAsync("alice", "pending.txt");
        var done = await rig.UploadAsync("alice", "done.txt");

        var refusedDelete = await rig.SendForErrorAsync("alice", HttpMethod.Delete, $"/api/sessions/s1/files/{pending}");
        var refusedCancel = await rig.SendForErrorAsync("alice", HttpMethod.Delete, $"/api/sessions/s1/files/{done}/upload");

        Assert.Equal((HttpStatusCode.Conflict, "file_upload_pending"), refusedDelete);
        Assert.Equal((HttpStatusCode.Conflict, "file_upload_complete"), refusedCancel);
        Assert.Equal(SessionFileState.Reserved, (await rig.Registry.GetAsync("s1", pending))!.State);
        Assert.Equal(SessionFileState.Ready, (await rig.Registry.GetAsync("s1", done))!.State);
        Assert.True(rig.Artifacts.Objects.ContainsKey(rig.Locator(done)));
    }

    [PostgreSqlFact]
    public async Task Only_the_uploader_or_the_owner_cancels_a_reservation_and_it_frees_the_quota()
    {
        await using var rig = await Rig.StartAsync(maxSessionFiles: 2);
        var alices = await rig.ReserveAsync("alice", "alice.txt");
        var bobs = await rig.ReserveAsync("bob", "bob.txt");
        Assert.Equal((HttpStatusCode.Conflict, "session_file_count_exceeded"),
            await rig.SendForErrorAsync("bob", HttpMethod.Post, "/api/sessions/s1/files/reserve",
                new { name = "third.txt", mimeType = "text/plain", size = 5 }));

        Assert.Equal(HttpStatusCode.Forbidden, await rig.CancelAsync("bob", alices));
        Assert.Equal(HttpStatusCode.Forbidden, await rig.CancelAsync("carol", bobs));
        Assert.Equal(HttpStatusCode.NotFound, await rig.CancelAsync("dave", bobs));
        Assert.Equal(HttpStatusCode.NotFound, await rig.SendAsync(null, HttpMethod.Delete,
            $"/api/shared/{rig.CollaboratorLink}/files/{bobs}/upload"));

        Assert.Equal(HttpStatusCode.NoContent, await rig.CancelAsync("bob", bobs));
        Assert.Equal(HttpStatusCode.NoContent, await rig.CancelAsync("alice", alices));

        Assert.Equal(SessionFileState.Deleted, (await rig.Registry.GetAsync("s1", alices))!.State);
        Assert.Equal(SessionFileState.Deleted, (await rig.Registry.GetAsync("s1", bobs))!.State);
        // The reservations no longer count, and a cancelled one cannot be completed afterwards.
        await rig.ReserveAsync("bob", "third.txt");
        Assert.Equal(HttpStatusCode.Conflict,
            await rig.SendAsync("bob", HttpMethod.Post, $"/api/sessions/s1/files/{bobs}/complete"));
    }

    [PostgreSqlFact]
    public async Task Deleting_a_presented_document_clears_the_presentation_and_takes_its_preview_along()
    {
        await using var rig = await Rig.StartAsync();
        var document = await rig.UploadAsync("alice", "notes.txt");
        var preview = await rig.UploadAsync("alice", "notes.preview.pdf.txt");
        // The worker's own link: claim moves the source to Converting, link points it at the PDF.
        await rig.Database.ExecuteAsync(
            $"UPDATE session_files SET preview_state = 'Queued' WHERE id = '{document}'");
        Assert.Equal(document, (await rig.Registry.ClaimPreviewAsync())!.Id);
        await rig.Registry.LinkPreviewAsync(document, preview, succeeded: true);
        Assert.Equal(HttpStatusCode.OK, await rig.SendAsync("bob", HttpMethod.Put,
            "/api/sessions/s1/files/presentation", new { fileId = document }));

        Assert.Equal((HttpStatusCode.Conflict, "file_is_preview"),
            await rig.SendForErrorAsync("bob", HttpMethod.Delete, $"/api/sessions/s1/files/{preview}"));
        Assert.Equal(HttpStatusCode.NoContent, await rig.DeleteAsync("bob", document));

        Assert.Empty(await rig.ListAsync("alice"));
        Assert.Empty(rig.Artifacts.Objects);
        Assert.Null((await rig.Registry.GetPresentationAsync("s1"))!.FileId);
    }

    [PostgreSqlFact]
    public async Task StartFilesAreReservedOnceAndOnlyByTheOwner()
    {
        await using var rig = await Rig.StartAsync();
        var state = StartFiles.New([new("one.txt", "text/plain", 5), new("two.txt", "text/plain", 5)], DateTime.UtcNow);
        await using var db = new Npgsql.NpgsqlConnection(rig.Database.Configuration.GetConnectionString("Postgres"));
        await db.OpenAsync();
        await using var cmd = new Npgsql.NpgsqlCommand("UPDATE sessions SET start_files=$1::jsonb WHERE id='s1'", db);
        cmd.Parameters.AddWithValue(JsonSerializer.Serialize(state));
        await cmd.ExecuteNonQueryAsync();
        const string url = "/api/sessions/s1/start-files";
        foreach (var who in new[] { "bob", "carol" })
            Assert.Equal(HttpStatusCode.NotFound, (await rig.Send(who, HttpMethod.Put, url + "/0", new StringContent("hello"))).StatusCode);
        using var first = await rig.Send("alice", HttpMethod.Put, url + "/0", new StringContent("hello"));
        Assert.Equal(HttpStatusCode.OK, first.StatusCode);
        var after = (await first.Content.ReadFromJsonAsync<StartFiles>())!;
        Assert.False(after.Confirmed);
        Assert.NotNull(after.Files[0].Id);
        Assert.Equal(HttpStatusCode.Conflict, (await rig.Send("alice", HttpMethod.Put, url + "/0", new StringContent("hello"))).StatusCode);
        Assert.Single(rig.Artifacts.Objects);
        Assert.Equal(HttpStatusCode.Conflict, (await rig.Send("alice", HttpMethod.Post, url + "/without-missing", new { state.Revision })).StatusCode);
        using var release = await rig.Send("alice", HttpMethod.Post, url + "/without-missing", new { after.Revision });
        Assert.True((await release.Content.ReadFromJsonAsync<StartFiles>())!.Confirmed);
    }

    [PostgreSqlFact]
    public async Task StartFilesReleaseOnlyTheLateUploadsOwnReservation()
    {
        await using var rig = await Rig.StartAsync();
        var state = StartFiles.New([new("one.txt", "text/plain", 5)], DateTime.UtcNow);
        await using var db = new Npgsql.NpgsqlConnection(rig.Database.Configuration.GetConnectionString("Postgres"));
        await db.OpenAsync();
        await using var cmd = new Npgsql.NpgsqlCommand("UPDATE sessions SET start_files=$1::jsonb WHERE id='s1'", db);
        cmd.Parameters.AddWithValue(JsonSerializer.Serialize(state));
        await cmd.ExecuteNonQueryAsync();

        const string url = "/api/sessions/s1/start-files/0";
        TaskCompletionSource held = new(TaskCreationOptions.RunContinuationsAsynchronously);
        TaskCompletionSource resume = new(TaskCreationOptions.RunContinuationsAsynchronously);
        rig.Artifacts.BeforePut = () => held.TrySetResult() ? resume.Task : Task.CompletedTask;
        var first = rig.Send("alice", HttpMethod.Put, url, new StringContent("first"));
        await held.Task.WaitAsync(TimeSpan.FromSeconds(10));
        try
        {
            var store = new StartFileStore(rig.Database.Configuration);
            await store.ChangeAsync("alice", "s1", (s, now) => s.WithFile(0,
                s.Files[0] with { UploadUntil = now.AddSeconds(-1) }), default);
            using var second = await rig.Send("alice", HttpMethod.Put, url, new StringContent("again"));
            Assert.Equal(HttpStatusCode.OK, second.StatusCode);
        }
        finally { resume.TrySetResult(); }
        using var late = await first;
        Assert.Equal(HttpStatusCode.Conflict, late.StatusCode);
        Assert.Single(await rig.ListAsync("alice"));
        Assert.Equal("again", System.Text.Encoding.UTF8.GetString(Assert.Single(rig.Artifacts.Objects).Value.Bytes));
    }

    private sealed class Rig : IAsyncDisposable
    {
        private readonly WebApplication _app;
        private readonly HttpClient _http;

        private Rig(PostgresSharingDatabase database, PostgresSessionFileRegistry registry,
            MemoryArtifacts artifacts, WebApplication app, string viewerLink, string collaboratorLink)
        {
            Database = database;
            Registry = registry;
            Artifacts = artifacts;
            _app = app;
            _http = new HttpClient { BaseAddress = new Uri(app.Urls.Single()) };
            ViewerLink = viewerLink;
            CollaboratorLink = collaboratorLink;
        }

        public PostgresSharingDatabase Database { get; }
        public PostgresSessionFileRegistry Registry { get; }
        public MemoryArtifacts Artifacts { get; }
        public string ViewerLink { get; }
        public string CollaboratorLink { get; }

        public static async Task<Rig> StartAsync(int maxSessionFiles = 200, bool licensed = true)
        {
            var database = await PostgresSharingDatabase.CreateAsync(pooling: false);
            foreach (var user in new[] { "alice", "bob", "carol", "dave" }) await database.AddUserAsync(user);
            await database.AddSessionAsync("alice", "s1");
            await database.Shares.UpsertDirectAsync("alice", "s1", "bob", ShareRole.Collaborator);
            await database.Shares.UpsertDirectAsync("alice", "s1", "carol", ShareRole.Viewer);
            var viewerLink = await database.Shares.CreateLinkAsync("alice", "s1", ShareRole.Viewer, null);
            var collaboratorLink = await database.Shares.CreateLinkAsync("alice", "s1", ShareRole.Collaborator, null);
            var registry = new PostgresSessionFileRegistry(database.Configuration);
            await registry.InitializeAsync();
            var artifacts = new MemoryArtifacts();
            var options = new SessionFileOptions { MaxSessionFiles = maxSessionFiles };

            var builder = WebApplication.CreateBuilder();
            builder.Logging.ClearProviders();
            builder.WebHost.UseUrls("http://127.0.0.1:0");
            builder.Services.AddAuthentication(HeaderUser.Scheme)
                .AddScheme<AuthenticationSchemeOptions, HeaderUser>(HeaderUser.Scheme, null);
            builder.Services.AddAuthorization();
            builder.Services.AddSingleton<ISessionAccessService>(
                new SessionAccessService(database.Shares, new FakeEnterpriseLicense(licensed)));
            builder.Services.AddSingleton<IArtifactStore>(artifacts);
            builder.Services.AddSingleton(options);
            builder.Services.AddSingleton<IAgentCallbackAuthorizer, AgentCallbackAuthorizer>();
            builder.Services.AddSingleton(DispatchProxy.Create<IProjectFileAccess, Unused>());
            builder.Services.AddSingleton<ISessionStore>(database.Sessions);
            builder.Services.AddSingleton(new StartFileStore(database.Configuration));
            builder.Services.AddSingleton<ISessionFileService>(new SessionFileService(
                registry, artifacts, DispatchProxy.Create<IAgentFileClient, Unused>(),
                DispatchProxy.Create<ISessionService, Unused>(), options));
            builder.Services.AddControllers()
                .AddApplicationPart(typeof(SessionFilesController).Assembly)
                .ConfigureApplicationPartManager(manager => manager.FeatureProviders.Add(new OnlyFileControllers()));
            var app = builder.Build();
            app.UseAuthentication();
            app.UseAuthorization();
            app.MapControllers();
            await app.StartAsync();
            return new Rig(database, registry, artifacts, app, viewerLink.Token, collaboratorLink.Token);
        }

        public string Locator(string fileId) =>
            Artifacts.Objects.Keys.Single(key => key.Contains(fileId, StringComparison.Ordinal));

        public async Task<string> ReserveAsync(string user, string name)
        {
            using var response = await Send(user, HttpMethod.Post, "/api/sessions/s1/files/reserve",
                new { name, mimeType = "text/plain", size = 5 });
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
            return json.RootElement.GetProperty("file").GetProperty("id").GetString()!;
        }

        public async Task<string> UploadAsync(string user, string name)
        {
            var id = await ReserveAsync(user, name);
            using (var put = new HttpRequestMessage(HttpMethod.Put, $"/api/sessions/s1/files/{id}/content"))
            {
                put.Headers.Add(HeaderUser.Header, user);
                put.Content = new ByteArrayContent("hello"u8.ToArray());
                using var stored = await _http.SendAsync(put);
                Assert.Equal(HttpStatusCode.NoContent, stored.StatusCode);
            }
            Assert.Equal(HttpStatusCode.OK,
                await SendAsync(user, HttpMethod.Post, $"/api/sessions/s1/files/{id}/complete"));
            return id;
        }

        public async Task<string[]> ListAsync(string user)
        {
            using var response = await Send(user, HttpMethod.Get, "/api/sessions/s1/files");
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
            return json.RootElement.EnumerateArray().Select(file => file.GetProperty("name").GetString()!).ToArray();
        }

        public Task<HttpStatusCode> DeleteAsync(string user, string fileId) =>
            SendAsync(user, HttpMethod.Delete, $"/api/sessions/s1/files/{fileId}");

        public Task<HttpStatusCode> CancelAsync(string user, string fileId) =>
            SendAsync(user, HttpMethod.Delete, $"/api/sessions/s1/files/{fileId}/upload");

        public async Task<HttpStatusCode> SendAsync(string? user, HttpMethod method, string path, object? body = null)
        {
            using var response = await Send(user, method, path, body);
            return response.StatusCode;
        }

        public async Task<(HttpStatusCode, string?)> SendForErrorAsync(
            string user, HttpMethod method, string path, object? body = null)
        {
            using var response = await Send(user, method, path, body);
            using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
            return (response.StatusCode, json.RootElement.GetProperty("code").GetString());
        }

        public async Task<HttpResponseMessage> Send(string? user, HttpMethod method, string path, object? body = null, string? callback = null)
        {
            using var request = new HttpRequestMessage(method, path);
            if (callback is not null) request.Headers.Add("X-Agent-Token", callback);
            if (user is not null) request.Headers.Add(HeaderUser.Header, user);
            if (body is not null) request.Content = body as HttpContent ?? JsonContent.Create(body);
            return await _http.SendAsync(request);
        }

        public async ValueTask DisposeAsync()
        {
            _http.Dispose();
            await _app.StopAsync();
            await _app.DisposeAsync();
            await Database.DisposeAsync();
        }
    }

    /// <summary>The signed-in user, named by a header: what the real OIDC handler yields as preferred_username.</summary>
    internal sealed class HeaderUser(
        IOptionsMonitor<AuthenticationSchemeOptions> options, ILoggerFactory logger, UrlEncoder encoder)
        : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
    {
        public const string Scheme = "header-user";
        public const string Header = "X-Test-User";

        protected override Task<AuthenticateResult> HandleAuthenticateAsync()
        {
            var user = Request.Headers[Header].ToString();
            if (string.IsNullOrEmpty(user)) return Task.FromResult(AuthenticateResult.NoResult());
            var identity = new ClaimsIdentity([new Claim("preferred_username", user)], Scheme);
            return Task.FromResult(AuthenticateResult.Success(
                new AuthenticationTicket(new ClaimsPrincipal(identity), Scheme)));
        }
    }

    private sealed class OnlyFileControllers
        : Microsoft.AspNetCore.Mvc.Controllers.ControllerFeatureProvider
    {
        protected override bool IsController(TypeInfo type) =>
            base.IsController(type) &&
            (type == typeof(InternalSessionFilesController) || type == typeof(StartFilesController) || type == typeof(SessionFilesController) || type == typeof(SharedSessionFilesController));
    }

    public class Unused : DispatchProxy
    {
        protected override object? Invoke(MethodInfo? method, object?[]? args) =>
            throw new InvalidOperationException($"{method?.Name} is not on the delete path.");
    }

    internal sealed class MemoryArtifacts : IArtifactStore
    {
        public System.Collections.Concurrent.ConcurrentDictionary<string, (byte[] Bytes, string? Type)> Objects { get; } = new();
        public bool IsConfigured => true;
        public bool CanServeBrowsersDirectly => false;
        public Func<Task>? BeforePut { get; set; }
        public async Task<bool> TryPutStreamAsync(string key, Stream content, string? contentType,
            long? contentLength = null, CancellationToken ct = default)
        {
            using var buffer = new MemoryStream();
            await content.CopyToAsync(buffer, ct);
            if (BeforePut is not null) await BeforePut();
            Objects[key] = (buffer.ToArray(), contentType);
            return true;
        }
        public string PresignPut(string key, TimeSpan ttl) => throw new NotSupportedException();
        public string PresignGet(string key, TimeSpan ttl) => throw new NotSupportedException();
        public Task<string?> GetTextAsync(string key, CancellationToken ct = default) => Task.FromResult<string?>(null);
        public Task<ArtifactObjectInfo?> HeadAsync(string key, CancellationToken ct = default) =>
            Task.FromResult(Objects.TryGetValue(key, out var stored)
                ? new ArtifactObjectInfo(stored.Bytes.Length, stored.Type)
                : null);
        public Task<Stream?> OpenReadAsync(string key, CancellationToken ct = default) =>
            Task.FromResult<Stream?>(Objects.TryGetValue(key, out var stored) ? FixtureResponse.Open(stored.Bytes) : null);
        public Task DeleteAsync(string key, CancellationToken ct = default)
        {
            Objects.TryRemove(key, out _);
            return Task.CompletedTask;
        }
    }
}

[CollectionDefinition(Name, DisableParallelization = true)]
public sealed class SessionFileDeleteHttpCollection
{
    public const string Name = "session-file-delete-http";
}
