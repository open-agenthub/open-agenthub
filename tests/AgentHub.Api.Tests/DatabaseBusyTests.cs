using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using AgentHub.Api.Persistence;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Npgsql;
using Xunit;

namespace AgentHub.Api.Tests;

public sealed class DatabaseBusyTests
{
    [PostgreSqlFact]
    public async Task A_request_without_a_database_connection_gets_a_plain_503_and_other_errors_stay()
    {
        var one = new NpgsqlConnectionStringBuilder(Environment.GetEnvironmentVariable(PostgreSqlFactAttribute.ConnectionStringEnvironmentVariable)!)
        { MaxPoolSize = 1, MinPoolSize = 0, Timeout = 1, ApplicationName = "busy-" + Guid.NewGuid().ToString("n") };
        await using var pool = NpgsqlDataSource.Create(one.ConnectionString);
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        await using var app = builder.Build();
        app.Use(DatabaseBusy.AnswerAsync);
        app.MapGet("/query", async () => { await using var c = await pool.OpenConnectionAsync(); return "ok"; });
        app.MapGet("/lock", string () => throw new DatabaseBusyException());
        // Its statement may have been carried out: "try again" would be the wrong advice.
        app.MapGet("/slow", async () =>
        {
            await using var c = await pool.OpenConnectionAsync();
            await using var command = new NpgsqlCommand("SELECT pg_sleep(5)", c) { CommandTimeout = 1 };
            await command.ExecuteNonQueryAsync();
        });
        await app.StartAsync();
        using var http = new HttpClient { BaseAddress = new Uri(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First()) };

        await using (await pool.OpenConnectionAsync()) await BusyAsync("/query");
        await BusyAsync("/lock");
        Assert.Equal("ok", await http.GetStringAsync("/query"));
        using var slow = await http.GetAsync("/slow");
        Assert.Equal(HttpStatusCode.InternalServerError, slow.StatusCode);

        async Task BusyAsync(string path)
        {
            using var answer = await http.GetAsync(path);
            Assert.Equal(HttpStatusCode.ServiceUnavailable, answer.StatusCode);
            Assert.Equal(TimeSpan.FromSeconds(5), answer.Headers.RetryAfter!.Delta);
            var body = await answer.Content.ReadFromJsonAsync<JsonElement>();
            Assert.Equal(("busy", DatabaseBusy.Message), (body.GetProperty("code").GetString(), body.GetProperty("error").GetString()));
        }
    }
}
