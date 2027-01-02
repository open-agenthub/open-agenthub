using System.Net.Http.Json;
using System.Security.Claims;
using AgentHub.Api.Controllers;
using AgentHub.Api.Models;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Xunit;

namespace AgentHub.Api.Tests;

// The rig's session id is fixed and advisory locks are per database: not next to the other user of both.
[Collection("ScheduleClusterRig on Postgres")]
public class TaskRaceTests
{
    [PostgreSqlFact]
    public async Task RemovingAnUploadSiteSurvivesAStaleEditor()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        await using var rig = await ScheduleClusterRig.Start();
        rig.Record.ProjectId = null;
        await db.UpsertSessionAsync(rig.Record);
        var first = rig.CreateService(db);
        var second = rig.CreateService(db);
        const string a = "https://example.com", b = "https://reports.example.com";
        var initial = new UpdateSessionRequest { OwnerMoves = true, ScheduledBrowser = true,
            RoutineUploadSites = [a], ExpectedRoutineUploadSites = [] };
        await first.UpdateSessionAsync("owner", "sid", initial);
        var old = rig.UploadSnapshot;
        var stale = initial with { ExpectedRoutineUploadSites = [a], RoutineUploadSites = [a, b] };
        await first.UpdateSessionAsync("owner", "sid", stale with { RoutineUploadSites = [] });
        var context = new DefaultHttpContext {
            User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("preferred_username", "owner")]))
        };
        var controller = new SessionsController(second, null!, []) { ControllerContext = new() { HttpContext = context } };
        foreach (var request in new[] { stale, stale with { ExpectedRoutineUploadSites = null } })
        {
            var result = await controller.Update("sid", request, default);
            var conflict = Assert.IsType<ConflictObjectResult>(result.Result);
            Assert.Contains("upload_sites_changed", System.Text.Json.JsonSerializer.Serialize(conflict.Value));
            Assert.Empty((await db.Sessions.GetByIdAsync("sid"))!.RoutineUploadSites);
            Assert.Equal("", rig.UploadSnapshot);
        }
        await second.UpdateSessionAsync("owner", "sid", stale with { ExpectedRoutineUploadSites = [], RoutineUploadSites = [b] });
        Assert.NotEqual(old, rig.UploadSnapshot);
        Assert.Equal(b, Assert.Single((await db.Sessions.GetByIdAsync("sid"))!.RoutineUploadSites).Key);
        await first.UpdateSessionAsync("owner", "sid", stale with { ScheduledBrowser = false });
        Assert.Empty((await db.Sessions.GetByIdAsync("sid"))!.RoutineUploadSites);
        Assert.Equal("", rig.UploadSnapshot);
    }

    [PostgreSqlFact]
    public async Task OnlyOnePatchCanReplaceTheSameTask()
    {
        await using var db = await PostgresSharingDatabase.CreateAsync();
        await using var rig = await ScheduleClusterRig.Start();
        rig.Record.Prompt = "original";
        rig.Record.ProjectId = null;
        await db.UpsertSessionAsync(rig.Record);
        var service = rig.CreateService(db);
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        await using var app = builder.Build();
        app.MapPatch("/api/sessions/{id}", async (string id, UpdateSessionRequest request, HttpContext context) =>
        {
            context.User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("preferred_username", "owner")]));
            var controller = new SessionsController(service, null!, []) { ControllerContext = new() { HttpContext = context } };
            var result = (ObjectResult)(await controller.Update(id, request, context.RequestAborted)).Result!;
            return Results.Json(result.Value, statusCode: result.StatusCode);
        });
        await app.StartAsync();
        using var client = new HttpClient { BaseAddress = new Uri(app.Urls.Single()) };
        Task<HttpResponseMessage> Patch(string prompt) => client.PatchAsJsonAsync("/api/sessions/sid",
            new { title = prompt, prompt, expectedPrompt = "original" });
        var responses = await Task.WhenAll(Patch("first"), Patch("second"));
        Assert.Equal(new[] { 200, 409 }, responses.Select(r => (int)r.StatusCode).Order());
        // A retry after the lock is free must still fail before changing either field.
        var stale = await Patch("stale");
        Assert.Equal(409, (int)stale.StatusCode);
        Assert.Contains("task_changed", await stale.Content.ReadAsStringAsync());
        var stored = (await db.GetSessionAsync("owner", "sid"))!;
        Assert.Equal(responses[0].IsSuccessStatusCode ? "first" : "second", stored.Prompt);
        Assert.Equal(stored.Prompt, stored.Title);
        Assert.Equal(stored.Prompt, rig.TemplateEnvValue(AgentHub.Api.Services.ScheduledTemplatePrompt.Variable));
    }
}
