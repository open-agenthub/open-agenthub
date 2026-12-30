using System.Net;
using System.Net.Http.Json;
using System.Security.Claims;
using AgentHub.Api.Controllers;
using AgentHub.Api.Persistence;
using Microsoft.AspNetCore.Http;
using AgentHub.Api.Models;
using AgentHub.Api.Services;
using k8s;
using Microsoft.AspNetCore.Builder;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace AgentHub.Api.Tests;

public class GitPatHttpTests
{
    [PostgreSqlFact]
    public async Task GuardedWritesRequireTheExpectedToken()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync(pooling: false);
        bool race = true;
        var builderCluster = WebApplication.CreateBuilder();
        builderCluster.Logging.ClearProviders();
        await using var api = builderCluster.Build();
        api.Urls.Add("http://127.0.0.1:0");
        string? stored = null;
        string? submittedVersion = null;
        const string path = "/api/v1/namespaces/{ns}/secrets";
        api.MapGet(path + "/{name}", () => stored is null ? Results.NotFound() : Results.Text(stored, "application/json"));
        async Task<IResult> Save(HttpRequest request)
        {
            if (race || (stored is not null && HttpMethods.IsPost(request.Method))) return Results.Conflict();
            var secret = await request.ReadFromJsonAsync<System.Text.Json.Nodes.JsonObject>();
            var metadata = secret!["metadata"]!;
            submittedVersion = metadata["resourceVersion"]?.ToString();
            metadata["resourceVersion"] = "7";
            stored = secret.ToJsonString();
            return Results.Text(stored, "application/json");
        }
        api.MapPost(path, Save);
        api.MapPut(path + "/{name}", Save);
        await api.StartAsync();
        using var cluster = new Kubernetes(new KubernetesClientConfiguration { Host = api.Urls.Single() });
        var service = new KubernetesSessionService(database.Configuration, database.Sessions, null!, null!, null!, null!, null!, null!,
            null!, null!, null!, null!, NullLogger<KubernetesSessionService>.Instance,
            cluster: cluster,
            runtimeUpdateLock: new PostgresSessionExpiryLock(database.Configuration));
        var builder = WebApplication.CreateBuilder(); builder.Logging.ClearProviders();
        builder.Services.AddSingleton<ISessionService>(service);
        builder.Services.AddControllers().AddApplicationPart(typeof(CredentialsController).Assembly);
        builder.Services.AddAuthorization();
        await using var app = builder.Build(); app.Urls.Add("http://127.0.0.1:0");
        app.Use(async (context, next) =>
        {
            context.User = new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "alice")], "proof"));
            await next();
        });
        app.UseAuthorization();
        app.MapControllers();
        await app.StartAsync();
        try
        {
            using var http = new HttpClient { BaseAddress = new Uri(app.Urls.Single()) };
            const string url = "/api/credentials/git-pats";
            Task<HttpResponseMessage> Write(string expectedId) => http.PostAsJsonAsync(url,
                new { kind = "forgejo", host = "git.example.com", token = "sample", expectedId });
            Assert.Equal(HttpStatusCode.Conflict, (await Write("none")).StatusCode);
            race = false;
            var first = await Write("none");
            Assert.True(first.IsSuccessStatusCode, await first.Content.ReadAsStringAsync());
            var id = (await first.Content.ReadFromJsonAsync<GitPatInfo>())!.Id;
            var original = stored;
            var conflict = await Write("none");
            Assert.Equal(HttpStatusCode.Conflict, conflict.StatusCode);
            Assert.Contains("Refresh", (await conflict.Content.ReadFromJsonAsync<Microsoft.AspNetCore.Mvc.ProblemDetails>())!.Detail);
            Assert.Equal(HttpStatusCode.Conflict, (await Write("different")).StatusCode);
            race = true;
            Assert.Equal(HttpStatusCode.Conflict, (await Write(id)).StatusCode);
            Assert.Equal(original, stored);
            race = false;
            Assert.Equal(HttpStatusCode.OK, (await Write(id)).StatusCode);
            Assert.Equal("7", submittedVersion);
            var legacy = await http.PostAsJsonAsync(url, new { kind = "forgejo", host = "git.example.com", token = "rotated" });
            Assert.Equal(id, (await legacy.Content.ReadFromJsonAsync<GitPatInfo>())!.Id);
            Assert.Equal(HttpStatusCode.NoContent, (await http.DeleteAsync($"{url}/{id}")).StatusCode);
            Assert.Equal(HttpStatusCode.Conflict, (await Write(id)).StatusCode);
        }
        finally { await app.StopAsync(); }
    }
}
