using System.Net.Http.Json;
using Microsoft.AspNetCore.Authentication;
using HeaderUser = AgentHub.Api.Tests.SessionFileDeleteHttpPostgresTests.HeaderUser;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.DependencyInjection;
using AgentHub.Api.Controllers;
using AgentHub.Api.Ee.Identity;
using AgentHub.Api.Ee.Usage;
using AgentHub.Api.Licensing;
using AgentHub.Api.Models;
using AgentHub.Api.Otel;
using AgentHub.Api.Persistence;
using AgentHub.Api.Usage;
using Microsoft.Extensions.Configuration;
using Npgsql;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>
/// Postgres-backed tests for the usage cost split (reported vs estimated), the monthly
/// rollup that feeds usage limits, the enterprise limit store and the user-group store.
/// Skipped unless AGENTHUB_TEST_POSTGRES_CONNECTION_STRING is set (same pattern as the
/// other *_PostgresTests).
/// </summary>
public class UsageStoresPostgresTests
{
    [PostgreSqlFact]
    public async Task QuarterHourUsageCombinesMatchingChangesAndKeepsThePeak()
    {
        await using var db = await PostgresUsageDatabase.CreateAsync();
        await db.AddSessionAsync("s", "alice", AgentAuthMode.ApiKey);
        await db.Usage.AddDeltaAsync(new SessionUsageDelta { SessionId = "s", CostUsd = 2, InputTokens = 100 });
        await db.ExecuteAsync("""
            UPDATE usage_events SET recorded_at = clock_timestamp() - interval '15 minutes';
            UPDATE session_usage SET input_tokens = input_tokens + 3, memory_bytes = 700;
            UPDATE session_usage SET input_tokens = input_tokens + 4, memory_bytes = 200;
            UPDATE sessions SET model_name = 'second';
            UPDATE session_usage SET input_tokens = input_tokens + 5;
            DO $$ BEGIN
                IF (SELECT count(*) FROM usage_events) <> 3 OR
                    NOT EXISTS (SELECT FROM usage_events WHERE input_tokens = 7 AND peak_memory_bytes = 700) OR
                    NOT EXISTS (SELECT FROM usage_events WHERE input_tokens = 5 AND model = 'second') OR
                    (SELECT sum(input_tokens) FROM usage_events) <> 112
                THEN RAISE EXCEPTION 'Unexpected quarter-hour usage totals'; END IF;
            END $$;
            """);
    }

    [PostgreSqlFact]
    public async Task RecordedPeriodsFollowLocalMidnightAcrossSessionUpdates()
    {
        await using var db = await PostgresUsageDatabase.CreateAsync();
        await db.AddSessionAsync("s", "alice", AgentAuthMode.ApiKey);
        await db.ExecuteAsync("UPDATE sessions SET title='Report', model_name='small'");
        await db.Usage.AddDeltaAsync(new SessionUsageDelta { SessionId = "s", CostUsd = 2, InputTokens = 100 });
        await db.ExecuteAsync("UPDATE usage_events SET recorded_at='2026-03-31 21:59Z'; UPDATE sessions SET model_name='large'");
        await db.Usage.AddDeltaAsync(new SessionUsageDelta { SessionId = "s", CostUsd = 3, InputTokens = 200 });
        await db.ExecuteAsync("UPDATE usage_events SET recorded_at='2026-03-31 22:00Z' WHERE model='large'");
        await db.Sessions.DeleteAsync("s");
        var march = new DateOnly(2026, 3, 1);
        var april = march.AddMonths(1);
        const string zone = "Europe/Berlin";
        var row = Assert.Single(await db.Usage.PeriodsAsync("alice", march, april.AddDays(-1), zone, "month", default));
        Assert.Equal(march, row.Bucket);
        Assert.Equal("Deleted session · Report", row.Title);
        Assert.Equal("small", row.Model);
        Assert.Equal(100, row.InputTokens);
        Assert.Equal(2, row.ApiCostUsd);
        Assert.Empty(await db.Usage.PeriodsAsync("bob", march, april, zone, "day", default));
        var weeks = await db.Usage.PeriodsAsync("alice", march, april, zone, "week", default);
        Assert.Equal(2, weeks.Count);
        Assert.All(weeks, r => Assert.Equal(new DateOnly(2026, 3, 30), r.Bucket));
        Assert.Equal(april, weeks[1].Month);
        Assert.Equal(3, (await db.Usage.SummaryAsync("alice", DateTime.Parse("2026-03-31T22:00Z").ToUniversalTime(), null)).CostUsd);
        await db.AddSessionAsync("sub", "alice", AgentAuthMode.Subscription);
        await db.Usage.AddReportedUsageAsync("sub", "alice", "codex", UsageBilling.Subscription,
            new(120, 10, 0, 0, 0, 2, 8));
        await db.ExecuteAsync("UPDATE usage_events SET recorded_at='2026-03-31 22:01Z' WHERE session_id='sub'");

        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Services.AddControllers().AddApplicationPart(typeof(UsageController).Assembly);
        builder.Services.AddSingleton<IUsageStore>(db.Usage);
        builder.Services.AddSingleton(db.Users);
        builder.Services.AddSingleton(new UsageLimitService(db.Usage, db.Users, []));
        builder.Services.AddAuthentication(HeaderUser.Scheme)
            .AddScheme<AuthenticationSchemeOptions, HeaderUser>(HeaderUser.Scheme, null);
        await using var app = builder.Build();
        app.UseAuthentication();
        app.UseAuthorization();
        app.MapControllers();
        await app.StartAsync();
        using var client = new HttpClient { BaseAddress = new Uri(app.Urls.Single()) };
        const string url = "/api/usage/periods?start=2026-03-01&end=2026-04-01&zone=Europe/Berlin&unit=";
        Assert.Equal(System.Net.HttpStatusCode.Unauthorized, (await client.GetAsync(url + "day")).StatusCode);
        client.DefaultRequestHeaders.Add(HeaderUser.Header, "alice");
        Assert.Equal(System.Net.HttpStatusCode.BadRequest, (await client.GetAsync(url + "hour")).StatusCode);
        Assert.Equal(System.Net.HttpStatusCode.BadRequest,
            (await client.GetAsync(url.Replace("2026-04-01", "2026-02-01") + "day")).StatusCode);
        Assert.Equal(System.Net.HttpStatusCode.BadRequest,
            (await client.GetAsync(url.Replace("Europe/Berlin", "Unknown/Place") + "day")).StatusCode);
        var days = await client.GetFromJsonAsync<UsagePeriod[]>(url + "day&owner=bob");
        Assert.Equal(3, days!.Length);
        var sub = Assert.Single(days, r => r.Billing == UsageBilling.Subscription);
        Assert.Equal(0, sub.ApiCostUsd);
        Assert.Equal(april, sub.Bucket);
        if (Environment.GetEnvironmentVariable("PERIOD_PROOF_FILE") is { } path)
            await File.WriteAllTextAsync(path, System.Text.Json.JsonSerializer.Serialize(days, System.Text.Json.JsonSerializerOptions.Web));
    }

    /// <summary>Midnight comes twice in the Azores, and not at all in Santiago and Cairo, on the second day.</summary>
    /// <param name="before">In the last quarter hour of the first day; the other two are on the second.</param>
    [PostgreSqlTheory]
    [InlineData("Atlantic/Azores", "2026-10-24", "2026-10-24 23:45Z", "2026-10-25 00:30Z", "2026-10-25 01:30Z")]
    [InlineData("America/Santiago", "2026-09-05", "2026-09-06 03:45Z", "2026-09-06 04:00Z", "2026-09-06 04:15Z")]
    [InlineData("Africa/Cairo", "2026-04-23", "2026-04-23 21:45Z", "2026-04-23 22:00Z", "2026-04-23 22:15Z")]
    public async Task ADayWhoseMidnightIsRepeatedOrSkipped_HasExactlyItsOwnUsage(string zone, string day, string before, string first, string second)
    {
        await using var db = await PostgresUsageDatabase.CreateAsync();
        var times = new[] { before, first, second };
        for (var i = 0; i < times.Length; i++)
        {
            await db.AddSessionAsync($"s{i}", "alice", AgentAuthMode.ApiKey);
            await db.Usage.AddDeltaAsync(new SessionUsageDelta { SessionId = $"s{i}", CostUsd = 0.25, InputTokens = 1 });
            await db.ExecuteAsync($"UPDATE usage_events SET recorded_at='{times[i]}' WHERE session_id='s{i}'");
        }
        var (one, two) = (DateOnly.Parse(day), DateOnly.Parse(day).AddDays(1));

        var firstDay = await db.Usage.PeriodsAsync("alice", one, one, zone, "day", default);
        var secondDay = await db.Usage.PeriodsAsync("alice", two, two, zone, "day", default);
        var both = await db.Usage.PeriodsAsync("alice", one, two, zone, "day", default);

        Assert.Equal(["s0"], firstDay.Select(r => r.SessionId));
        Assert.All(firstDay, r => Assert.Equal(one, r.Bucket));
        Assert.Equal(["s1", "s2"], secondDay.Select(r => r.SessionId).Order());
        Assert.All(secondDay, r => Assert.Equal(two, r.Bucket));
        Assert.Equal(0.75, both.Sum(r => r.ApiCostUsd));
        Assert.Empty(await db.Usage.PeriodsAsync("alice", one.AddDays(-1), one.AddDays(-1), zone, "day", default));
        Assert.Empty(await db.Usage.PeriodsAsync("alice", two.AddDays(1), two.AddDays(1), zone, "day", default));
    }

    [PostgreSqlFact]
    public async Task ASummaryThatStartsWithinAQuarterHour_HasAllOfIt()
    {
        await using var db = await PostgresUsageDatabase.CreateAsync();
        await db.AddSessionAsync("s", "alice", AgentAuthMode.ApiKey);
        await db.Usage.AddDeltaAsync(new SessionUsageDelta { SessionId = "s", CostUsd = 1, InputTokens = 1 });
        // One row for the whole quarter, with the time of its first report.
        await db.ExecuteAsync("UPDATE usage_events SET recorded_at='2026-03-31 10:01Z'");
        async Task<double> From(string time) => (await db.Usage.SummaryAsync("alice", DateTime.Parse(time).ToUniversalTime(), null)).CostUsd;

        Assert.Equal(1, await From("2026-03-31T10:00Z"));
        Assert.Equal(1, await From("2026-03-31T10:14:59Z"));
        Assert.Equal(0, await From("2026-03-31T10:15Z"));
    }

    [PostgreSqlFact]
    public async Task DeletePreservesLastTitleAndSpend()
    {
        await using var db = await PostgresUsageDatabase.CreateAsync();
        await db.AddSessionAsync("s", "alice", AgentAuthMode.ApiKey);
        await db.Usage.AddDeltaAsync(new SessionUsageDelta { SessionId = "s", CostUsd = 2.50, InputTokens = 100 });
        await db.ExecuteAsync("UPDATE sessions SET title='Nightly report' WHERE id='s'");
        var before = Assert.Single(await db.Usage.ListByOwnerAsync("alice"));
        Assert.Equal("Nightly report", before.Title);
        await db.Sessions.DeleteAsync("s");
        var after = Assert.Single(await db.Usage.ListByOwnerAsync("alice"));
        Assert.Equal(2.50, before.CostUsd);
        if (Environment.GetEnvironmentVariable("USAGE_PROOF_FILE") is { } path)
            await File.WriteAllTextAsync(path, System.Text.Json.JsonSerializer.Serialize(after, System.Text.Json.JsonSerializerOptions.Web));
        Assert.Equal("Deleted session · Nightly report", after.Title);
        Assert.Equal(before.InputTokens, after.InputTokens);
        Assert.Equal(before.CostUsd, after.CostUsd);
        Assert.Equal(before.SessionId, after.SessionId);
    }

    [PostgreSqlFact]
    public async Task NewExecutionAddsFullFirstReportEvenWhenItExceedsOldCounters()
    {
        await using var db = await PostgresUsageDatabase.CreateAsync();
        await db.AddSessionAsync("s", "alice", AgentAuthMode.Subscription);
        await db.Usage.AddReportedExecutionUsageAsync("s", "alice", 0, "codex", UsageBilling.Subscription, new(100, 10, 0, 0, 0, 1, null));
        await db.Usage.AddReportedExecutionUsageAsync("s", "alice", 2, "codex", UsageBilling.Subscription, new(150, 20, 0, 0, 0, 1, null));
        await db.Usage.AddReportedExecutionUsageAsync("s", "alice", 2, "codex", UsageBilling.Subscription, new(150, 20, 0, 0, 0, 1, null));
        var usage = (await db.Usage.GetAsync("alice", "s"))!;
        Assert.Equal(250, usage.InputTokens);
        Assert.Equal(30, usage.OutputTokens);
        Assert.Equal(2, usage.Turns);
        await Assert.ThrowsAsync<InvalidOperationException>(() => db.Usage.AddReportedExecutionUsageAsync("s", "alice", 0, "codex", UsageBilling.Subscription, new(200, 30, 0, 0, 0, 2, null)));
        Assert.Equal(250, (await db.Usage.GetAsync("alice", "s"))!.InputTokens);
    }

    // ---------------------------------------------------------------- usage store

    [PostgreSqlFact]
    public async Task AnUnknownReportKeepsTheLastKnownBillingLabel()
    {
        await using var db = await PostgresUsageDatabase.CreateAsync();
        await db.AddSessionAsync("s", "alice", AgentAuthMode.Auto);
        await db.Usage.AddReportedUsageAsync("s", "alice", "codex", UsageBilling.Subscription, new(1, 0, 0, 0, 0, 1, null));
        await db.Usage.AddDeltaAsync(new SessionUsageDelta { SessionId = "s", InputTokens = 1 });
        Assert.Equal("subscription", Assert.Single(await db.Usage.ListByOwnerAsync("alice")).Billing);
        await db.Usage.AddReportedUsageAsync("s", "alice", "codex", UsageBilling.Unknown, new(2, 0, 0, 0, 0, 2, null));
        Assert.Equal("subscription", Assert.Single(await db.Usage.ListByOwnerAsync("alice")).Billing);
    }

    [PostgreSqlFact]
    public async Task LateDeltasKeepTheBillingOfDeletedSessions()
    {
        await using var db = await PostgresUsageDatabase.CreateAsync();
        await db.AddSessionAsync("api", "alice", AgentAuthMode.ApiKey);
        await db.AddSessionAsync("sub", "alice", AgentAuthMode.Subscription);
        await db.AddSessionAsync("auto", "alice", AgentAuthMode.Auto);
        await db.Sessions.SetUsageBillingAsync("auto", UsageBilling.Api);
        foreach (var id in new[] { "api", "sub", "auto" })
        {
            await db.Usage.AddDeltaAsync(new SessionUsageDelta { SessionId = id, CostUsd = 2 });
            await db.Sessions.DeleteAsync(id);
            await db.Usage.AddDeltaAsync(new SessionUsageDelta { SessionId = id, UserId = "bob", CostUsd = 1 });
        }

        var rows = (await db.Usage.ListByOwnerAsync("alice")).ToDictionary(row => row.SessionId);
        Assert.Equal("api", rows["api"].Billing);
        Assert.Equal(3, rows["api"].ApiCostUsd);
        Assert.Equal("subscription", rows["sub"].Billing);
        Assert.Equal(0, rows["sub"].ApiCostUsd);
        Assert.Equal("api", rows["auto"].Billing);
        Assert.Equal(3, rows["auto"].ApiCostUsd);
        Assert.Equal(6, await db.Usage.MonthToDateApiCostAsync("alice"));
        Assert.Equal(0, await db.Usage.MonthToDateApiCostAsync("bob"));
    }

    [PostgreSqlFact]
    public async Task AddDelta_TracksReportedAndEstimatedCost_WithAuthModeSnapshot()
    {
        await using var db = await PostgresUsageDatabase.CreateAsync();
        await db.AddSessionAsync("sess-sub", "alice", AgentAuthMode.Subscription);

        // The parser fills the aggregate counters AND the per-model buckets in lockstep.
        var delta = new SessionUsageDelta { SessionId = "sess-sub", CostUsd = 0, InputTokens = 1_000_000 };
        delta.ModelTokens["claude-opus-4-8"] = new ModelTokenUsage { InputTokens = 1_000_000 }; // $5
        await db.Usage.AddDeltaAsync(delta);
        await db.Usage.AddDeltaAsync(delta); // deltas accumulate

        var row = Assert.Single(await db.Usage.ListByOwnerAsync("alice"));
        Assert.Equal(2_000_000, row.InputTokens);
        Assert.Equal(0, row.CostUsd);
        Assert.Equal(10, row.EstimatedCostUsd, 6);
        Assert.Equal("Subscription", row.AuthMode);
        Assert.False(row.ApiBilled);
    }

    [PostgreSqlFact]
    public async Task Summary_SplitsApiCost_FromSubscriptionEstimate()
    {
        await using var db = await PostgresUsageDatabase.CreateAsync();
        await db.AddSessionAsync("s-api", "alice", AgentAuthMode.ApiKey);
        await db.AddSessionAsync("s-sub", "alice", AgentAuthMode.Subscription);

        var apiDelta = new SessionUsageDelta { SessionId = "s-api", CostUsd = 1.25, InputTokens = 100_000 };
        apiDelta.ModelTokens["claude-opus-4-8"] = new ModelTokenUsage { InputTokens = 100_000 };
        await db.Usage.AddDeltaAsync(apiDelta);

        var subDelta = new SessionUsageDelta { SessionId = "s-sub", CostUsd = 0, InputTokens = 1_000_000 };
        subDelta.ModelTokens["claude-opus-4-8"] = new ModelTokenUsage { InputTokens = 1_000_000 }; // $5
        await db.Usage.AddDeltaAsync(subDelta);

        var summary = await db.Usage.SummaryAsync("alice", null, null);
        Assert.Equal(1.25, summary.CostUsd, 6);
        Assert.Equal(1.25, summary.ApiCostUsd, 6);
        Assert.Equal(5, summary.SubscriptionEstimatedCostUsd, 6); // only the subscription session
        Assert.Equal(5.5, summary.EstimatedCostUsd, 6);           // both sessions estimated
    }

    [PostgreSqlFact]
    public async Task SubscriptionSession_ReportingACost_IsNotApiSpend()
    {
        // Claude Code 2.1.287 reports claude_code.cost.usage from its own price table for a
        // subscription login just as for an API key. That figure must not become API spend.
        await using var db = await PostgresUsageDatabase.CreateAsync();
        await db.AddSessionAsync("s-sub", "alice", AgentAuthMode.Subscription);
        await db.AddSessionAsync("s-api", "alice", AgentAuthMode.ApiKey);

        await db.Usage.AddDeltaAsync(new SessionUsageDelta { SessionId = "s-sub", CostUsd = 0.003255, InputTokens = 400, OutputTokens = 50 });
        await db.Usage.AddDeltaAsync(new SessionUsageDelta { SessionId = "s-api", CostUsd = 0.003255, InputTokens = 400, OutputTokens = 50 });

        var rows = (await db.Usage.ListByOwnerAsync("alice")).ToDictionary(r => r.SessionId);
        Assert.False(rows["s-sub"].ApiBilled);
        Assert.Equal("subscription", rows["s-sub"].Billing);
        Assert.Equal(0.003255, rows["s-sub"].CostUsd, 9); // what the CLI said, kept for reference
        Assert.Equal(0, rows["s-sub"].ApiCostUsd);
        Assert.True(rows["s-api"].ApiBilled);
        Assert.Equal(0.003255, rows["s-api"].ApiCostUsd, 9);

        var summary = await db.Usage.SummaryAsync("alice", null, null);
        Assert.Equal(0.003255, summary.CostUsd, 9);
        Assert.Equal(1, summary.ApiSessionCount);
        Assert.Equal(1, summary.SubscriptionSessionCount);
        Assert.Equal(450, summary.SubscriptionTokens);
        Assert.Equal(450, summary.ApiTokens);
        Assert.Equal(0.003255, await db.Usage.MonthToDateApiCostAsync("alice"), 9);
    }

    [PostgreSqlFact]
    public async Task AutoSession_FollowsTheLabelTheHubStored_AndIsUnknownWithoutOne()
    {
        await using var db = await PostgresUsageDatabase.CreateAsync();
        await db.AddSessionAsync("s-auto-api", "alice", AgentAuthMode.Auto);
        await db.AddSessionAsync("s-auto-tui", "alice", AgentAuthMode.Auto);
        await db.AddSessionAsync("s-auto-old", "alice", AgentAuthMode.Auto);
        await db.Sessions.SetUsageBillingAsync("s-auto-api", UsageBilling.Api);
        await db.Sessions.SetUsageBillingAsync("s-auto-tui", UsageBilling.Unknown);
        // A later upsert of the session (an edit) keeps the label the start stored.
        await db.AddSessionAsync("s-auto-api", "alice", AgentAuthMode.Auto);

        await db.Usage.AddDeltaAsync(new SessionUsageDelta { SessionId = "s-auto-api", CostUsd = 1 });
        await db.Usage.AddDeltaAsync(new SessionUsageDelta { SessionId = "s-auto-tui", CostUsd = 2 });
        await db.Usage.AddDeltaAsync(new SessionUsageDelta { SessionId = "s-auto-old", CostUsd = 4 });

        var rows = (await db.Usage.ListByOwnerAsync("alice")).ToDictionary(r => r.SessionId);
        Assert.Equal("api", rows["s-auto-api"].Billing);
        Assert.Equal("unknown", rows["s-auto-tui"].Billing);
        Assert.Equal("unknown", rows["s-auto-old"].Billing);
        Assert.Equal(1, await db.Usage.MonthToDateApiCostAsync("alice"), 6);
    }

    [PostgreSqlFact]
    public async Task OtlpPayload_CannotChangeTheBilling()
    {
        // The OTLP endpoint is unauthenticated: a payload claiming a subscription for an ApiKey
        // session, or naming another owner, changes nothing the hub decides.
        await using var db = await PostgresUsageDatabase.CreateAsync();
        await db.AddSessionAsync("s-api", "alice", AgentAuthMode.ApiKey);
        var payload = new OtlpMetricsParserTests.OtlpBuilder()
            .Resource(("agenthub.session_id", "s-api"), ("agenthub.owner", "mallory"), ("agenthub.billing", "subscription"))
            .TokenPoint("input", 100)
            .CostPoint(0.5)
            .Build();

        foreach (var delta in OtlpMetricsParser.Parse(payload)) await db.Usage.AddDeltaAsync(delta);

        var row = Assert.Single(await db.Usage.ListByOwnerAsync("alice"));
        Assert.Equal("api", row.Billing);
        Assert.Equal(0.5, await db.Usage.MonthToDateApiCostAsync("alice"), 6);
        Assert.Empty(await db.Usage.ListByOwnerAsync("mallory"));
    }

    [PostgreSqlFact]
    public async Task Usage_IsScopedToTheOwner()
    {
        await using var db = await PostgresUsageDatabase.CreateAsync();
        await db.AddSessionAsync("s-alice", "alice", AgentAuthMode.ApiKey);
        await db.AddSessionAsync("s-bob", "bob", AgentAuthMode.Subscription);
        await db.Usage.AddDeltaAsync(new SessionUsageDelta { SessionId = "s-alice", CostUsd = 1, InputTokens = 10 });
        // A payload naming another owner cannot move a session: the sessions registry decides.
        await db.Usage.AddDeltaAsync(new SessionUsageDelta { SessionId = "s-bob", UserId = "alice", CostUsd = 1, InputTokens = 20 });

        Assert.Equal("s-alice", Assert.Single(await db.Usage.ListByOwnerAsync("alice")).SessionId);
        Assert.Equal("s-bob", Assert.Single(await db.Usage.ListByOwnerAsync("bob")).SessionId);
        Assert.Null(await db.Usage.GetAsync("alice", "s-bob"));
        Assert.Null(await db.Usage.GetAsync("bob", "s-alice"));
        var alice = await db.Usage.SummaryAsync("alice", null, null);
        Assert.Equal(1, alice.SessionCount);
        Assert.Equal(10, alice.InputTokens);
        Assert.Equal(1, alice.CostUsd, 6);
        Assert.Equal(0, (await db.Usage.SummaryAsync("bob", null, null)).CostUsd, 6);
        Assert.Equal(0, await db.Usage.MonthToDateApiCostAsync("bob"), 6);
    }

    [PostgreSqlFact]
    public async Task ReportedUsage_AddsOnlyTheDifference_AndStaysWithItsOwner()
    {
        await using var db = await PostgresUsageDatabase.CreateAsync();
        await db.AddSessionAsync("s-codex", "alice", AgentAuthMode.Subscription);
        await db.AddSessionAsync("s-oc", "bob", AgentAuthMode.ApiKey);

        var first = new AgentUsageReport(400, 50, 600, 0, 20, 1, null);
        await db.Usage.AddReportedUsageAsync("s-codex", "alice", "codex", "subscription", first);
        await db.Usage.AddReportedUsageAsync("s-codex", "alice", "codex", "subscription", first); // repeated: adds nothing
        await db.Usage.AddReportedUsageAsync("s-codex", "alice", "codex", "subscription", first with { InputTokens = 800, Turns = 2 });
        // A fresh pod without the archived rollouts reports from zero again: counted in full.
        await db.Usage.AddReportedUsageAsync("s-codex", "alice", "codex", "subscription", new AgentUsageReport(10, 1, 0, 0, 0, 1, null));

        await db.Usage.AddReportedUsageAsync("s-oc", "bob", "opencode", "api", new AgentUsageReport(400, 50, 600, 0, 20, 1, 0.002));
        await db.Usage.AddReportedUsageAsync("s-oc", "bob", "opencode", "api", new AgentUsageReport(800, 100, 1200, 0, 40, 2, 0.005));

        var codex = Assert.Single(await db.Usage.ListByOwnerAsync("alice"));
        Assert.Equal(810, codex.InputTokens);
        Assert.Equal(51, codex.OutputTokens);
        Assert.Equal(600, codex.CacheReadTokens);
        Assert.Equal(20, codex.ReasoningTokens);
        Assert.Equal(3, codex.Turns);
        Assert.Equal("codex", codex.Source);
        Assert.Equal("subscription", codex.Billing);
        Assert.False(codex.CostReported);
        Assert.Equal(0, codex.EstimatedCostUsd); // the Claude price table says nothing about these tokens

        var opencode = Assert.Single(await db.Usage.ListByOwnerAsync("bob"));
        Assert.True(opencode.CostReported);
        Assert.Equal(0.005, opencode.ApiCostUsd, 9);
        Assert.Equal(0.005, await db.Usage.MonthToDateApiCostAsync("bob"), 9);
        Assert.Equal(0, await db.Usage.MonthToDateApiCostAsync("alice"), 9);

        // Owner scoping: neither owner sees the other's session.
        Assert.Null(await db.Usage.GetAsync("bob", "s-codex"));
        Assert.Null(await db.Usage.GetAsync("alice", "s-oc"));
        var alice = await db.Usage.SummaryAsync("alice", null, null);
        Assert.Equal(1, alice.SessionCount);
        Assert.Equal(3, alice.SubscriptionTurns);
        Assert.Equal(0, alice.CostUsd);
    }

    [PostgreSqlFact]
    public async Task Initialize_ClassifiesRowsFromBeforeTheSplit()
    {
        await using var db = await PostgresUsageDatabase.CreateAsync();
        await db.AddSessionAsync("old-sub", "alice", AgentAuthMode.Subscription);
        await db.AddSessionAsync("old-api", "alice", AgentAuthMode.ApiKey);
        await db.Usage.AddDeltaAsync(new SessionUsageDelta { SessionId = "old-sub", CostUsd = 3, InputTokens = 10 });
        await db.Usage.AddDeltaAsync(new SessionUsageDelta { SessionId = "old-api", CostUsd = 2, InputTokens = 10 });
        // As a database from before the split: its rows unclassified, and no record of the script.
        await db.ExecuteAsync("UPDATE session_usage SET billing = NULL, api_cost_usd = 0, usage_source = NULL; DELETE FROM schema_scripts");

        await db.Usage.InitializeAsync();

        var rows = (await db.Usage.ListByOwnerAsync("alice")).ToDictionary(r => r.SessionId);
        Assert.Equal("subscription", rows["old-sub"].Billing);
        Assert.Equal(0, rows["old-sub"].ApiCostUsd);
        Assert.Equal("api", rows["old-api"].Billing);
        Assert.Equal(2, rows["old-api"].ApiCostUsd);
        Assert.Equal("claude-otel", rows["old-api"].Source);
    }

    [PostgreSqlFact]
    public async Task MonthToDateApiCost_ComesFromTheMonthlyRollup()
    {
        await using var db = await PostgresUsageDatabase.CreateAsync();
        await db.AddSessionAsync("s-api", "alice", AgentAuthMode.ApiKey);

        await db.Usage.AddDeltaAsync(new SessionUsageDelta { SessionId = "s-api", CostUsd = 2 });
        await db.Usage.AddDeltaAsync(new SessionUsageDelta { SessionId = "s-api", CostUsd = 0.5 });

        Assert.Equal(2.5, await db.Usage.MonthToDateApiCostAsync("alice"), 6);
        Assert.Equal(0, await db.Usage.MonthToDateApiCostAsync("someone-else"), 6);
    }

    [PostgreSqlFact]
    public async Task AddResourceSample_AccumulatesDeltas_AndHandlesPodRestarts()
    {
        await using var db = await PostgresUsageDatabase.CreateAsync();
        await db.AddSessionAsync("sess-res", "alice", AgentAuthMode.Subscription);

        // First pod: two snapshots — totals follow the cumulative counters.
        await db.Usage.AddResourceSampleAsync("sess-res", "alice",
            new SessionResourceSample(CpuSeconds: 10, MemoryBytes: 500, RxBytes: 1_000, TxBytes: 100));
        await db.Usage.AddResourceSampleAsync("sess-res", "alice",
            new SessionResourceSample(CpuSeconds: 25, MemoryBytes: 300, RxBytes: 4_000, TxBytes: 250));

        var row = Assert.Single(await db.Usage.ListByOwnerAsync("alice"));
        Assert.Equal(25, row.CpuSeconds, 6);
        Assert.Equal(300, row.MemoryBytes);   // gauge: latest
        Assert.Equal(500, row.PeakMemoryBytes);
        Assert.Equal(4_000, row.RxBytes);
        Assert.Equal(250, row.TxBytes);

        // Resume = fresh pod, counters restart from zero: the full value is the delta.
        await db.Usage.AddResourceSampleAsync("sess-res", "alice",
            new SessionResourceSample(CpuSeconds: 5, MemoryBytes: 800, RxBytes: 500, TxBytes: 50));

        row = Assert.Single(await db.Usage.ListByOwnerAsync("alice"));
        Assert.Equal(30, row.CpuSeconds, 6);
        Assert.Equal(800, row.MemoryBytes);
        Assert.Equal(800, row.PeakMemoryBytes);
        Assert.Equal(4_500, row.RxBytes);
        Assert.Equal(300, row.TxBytes);

        // Resource samples and token deltas share the row without clobbering each other.
        await db.Usage.AddDeltaAsync(new SessionUsageDelta { SessionId = "sess-res", InputTokens = 42 });
        row = Assert.Single(await db.Usage.ListByOwnerAsync("alice"));
        Assert.Equal(42, row.InputTokens);
        Assert.Equal(30, row.CpuSeconds, 6);

        var summary = await db.Usage.SummaryAsync("alice", null, null);
        Assert.Equal(30, summary.CpuSeconds, 6);
        Assert.Equal(4_500, summary.RxBytes);
        Assert.Equal(300, summary.TxBytes);
    }

    // ---------------------------------------------------------------- group store

    [PostgreSqlFact]
    public async Task Groups_ReplaceAndRoles_DriveAdminChecks()
    {
        await using var db = await PostgresUsageDatabase.CreateAsync();
        await db.Groups.ReplaceGroupsAsync("alice", new[] { "devs", "leads" });
        await db.Groups.ReplaceGroupsAsync("bob", new[] { "devs" });

        Assert.Equal(new[] { "devs", "leads" }, await db.Groups.GetGroupsAsync("alice"));
        Assert.False(await db.Groups.AnyAdminGroupAsync());
        Assert.False(await db.Groups.IsInAdminGroupAsync("alice"));

        await db.Groups.SetGroupRoleAsync("leads", UserGroupStore.AdminRole);
        Assert.True(await db.Groups.AnyAdminGroupAsync());
        Assert.True(await db.Groups.IsInAdminGroupAsync("alice"));
        Assert.False(await db.Groups.IsInAdminGroupAsync("bob"));

        // Membership refresh from a new token drops the group -> admin right goes with it.
        await db.Groups.ReplaceGroupsAsync("alice", new[] { "devs" });
        Assert.False(await db.Groups.IsInAdminGroupAsync("alice"));

        var groups = await db.Groups.ListGroupsAsync();
        Assert.Equal(2, groups.Count); // devs (2 members), leads (role mapping, 0 members)
        Assert.Equal(2, groups.Single(g => g.Name == "devs").MemberCount);
        Assert.Equal(UserGroupStore.AdminRole, groups.Single(g => g.Name == "leads").Role);

        await db.Groups.SetGroupRoleAsync("leads", null); // clear mapping
        Assert.False(await db.Groups.AnyAdminGroupAsync());
    }

    // ---------------------------------------------------------------- limit store + provider

    [PostgreSqlFact]
    public async Task LimitStore_ResolvesStrictestApplicableLimit()
    {
        await using var db = await PostgresUsageDatabase.CreateAsync();
        await db.Limits.SetAsync("global", "", 100);
        await db.Limits.SetAsync("group", "devs", 50);
        await db.Limits.SetAsync("user", "alice", 10);
        await db.Groups.ReplaceGroupsAsync("alice", new[] { "devs" });
        await db.Groups.ReplaceGroupsAsync("bob", new[] { "devs" });

        var provider = new EeUsageLimitProvider(new FakeLicense(true), db.Limits, db.Groups);
        Assert.Equal((10d, "user"), await ResolveAsync(provider, "alice"));
        Assert.Equal((50d, "group"), await ResolveAsync(provider, "bob"));
        Assert.Equal((100d, "global"), await ResolveAsync(provider, "carol"));

        await db.Limits.DeleteAsync("global", "");
        Assert.Null(await provider.GetLimitAsync("carol"));
    }

    [PostgreSqlFact]
    public async Task LimitProvider_ReturnsNothing_WithoutValidLicense()
    {
        await using var db = await PostgresUsageDatabase.CreateAsync();
        await db.Limits.SetAsync("global", "", 100);
        var provider = new EeUsageLimitProvider(new FakeLicense(false), db.Limits, db.Groups);
        Assert.Null(await provider.GetLimitAsync("alice"));
    }

    [PostgreSqlFact]
    public async Task UserDirectory_PersonalLimit_RoundTrips()
    {
        await using var db = await PostgresUsageDatabase.CreateAsync();
        Assert.Null(await db.Users.GetUsageLimitAsync("alice"));
        await db.Users.SetUsageLimitAsync("alice", 25);
        Assert.Equal(25, await db.Users.GetUsageLimitAsync("alice"));
        await db.Users.SetUsageLimitAsync("alice", null);
        Assert.Null(await db.Users.GetUsageLimitAsync("alice"));
    }

    private static async Task<(double, string)?> ResolveAsync(EeUsageLimitProvider provider, string owner)
        => await provider.GetLimitAsync(owner) is { } l ? (l.LimitUsd, l.Source) : null;

    private sealed class FakeLicense(bool enabled) : IEnterpriseLicense
    {
        public LicenseStatus Status => enabled
            ? new LicenseStatus { Valid = true }
            : new LicenseStatus { Valid = false, Reason = "test" };
        public bool Enabled => enabled;
        public Task ReloadAsync(CancellationToken ct = default) => Task.CompletedTask;
    }
}

internal sealed class PostgresUsageDatabase : IAsyncDisposable
{
    private readonly string _baseConnectionString;
    private readonly string _schema;

    private PostgresUsageDatabase(string baseConnectionString, string schema,
        PostgresUsageStore usage, PostgresSessionStore sessions, UserGroupStore groups,
        UsageLimitStore limits, UserDirectory users)
    {
        _baseConnectionString = baseConnectionString;
        _schema = schema;
        Usage = usage;
        Sessions = sessions;
        Groups = groups;
        Limits = limits;
        Users = users;
    }

    public PostgresUsageStore Usage { get; }
    public PostgresSessionStore Sessions { get; }
    public UserGroupStore Groups { get; }
    public UsageLimitStore Limits { get; }
    public UserDirectory Users { get; }

    public static async Task<PostgresUsageDatabase> CreateAsync()
    {
        var baseConnectionString = Environment.GetEnvironmentVariable(
            PostgreSqlFactAttribute.ConnectionStringEnvironmentVariable);
        if (string.IsNullOrWhiteSpace(baseConnectionString))
        {
            throw new InvalidOperationException(
                $"{PostgreSqlFactAttribute.ConnectionStringEnvironmentVariable} is required.");
        }

        var schema = $"usage_test_{Guid.NewGuid():N}";
        await using (var connection = new NpgsqlConnection(baseConnectionString))
        {
            await connection.OpenAsync();
            await using var command = new NpgsqlCommand($"CREATE SCHEMA \"{schema}\"", connection);
            await command.ExecuteNonQueryAsync();
        }

        var builder = new NpgsqlConnectionStringBuilder(baseConnectionString) { SearchPath = schema, Pooling = false };
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["ConnectionStrings:Postgres"] = builder.ConnectionString
            })
            .Build();

        var sessions = new PostgresSessionStore(configuration);
        var usage = new PostgresUsageStore(configuration);
        var groups = new UserGroupStore(configuration);
        var limits = new UsageLimitStore(configuration);
        var users = new UserDirectory(configuration);

        try
        {
            await sessions.InitializeAsync(); // usage joins the sessions table
            await new PostgresProjectStore(configuration).InitializeAsync();
            await usage.InitializeAsync();
            await groups.InitializeAsync();
            await limits.InitializeAsync();
            await users.InitializeAsync();
            return new PostgresUsageDatabase(baseConnectionString, schema, usage, sessions, groups, limits, users);
        }
        catch
        {
            await DropSchemaAsync(baseConnectionString, schema);
            throw;
        }
    }

    public Task AddSessionAsync(string id, string owner, AgentAuthMode authMode)
        => Sessions.UpsertAsync(new SessionRecord
        {
            Id = id,
            Owner = owner,
            AuthMode = authMode,
            CallbackToken = $"token-{id}"
        });

    public async Task ExecuteAsync(string sql)
    {
        var builder = new NpgsqlConnectionStringBuilder(_baseConnectionString) { SearchPath = _schema, Pooling = false };
        await using var connection = new NpgsqlConnection(builder.ConnectionString);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand(sql, connection);
        await command.ExecuteNonQueryAsync();
    }

    public ValueTask DisposeAsync()
        => new(DropSchemaAsync(_baseConnectionString, _schema));

    private static async Task DropSchemaAsync(string connectionString, string schema)
    {
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand(
            $"DROP SCHEMA IF EXISTS \"{schema}\" CASCADE",
            connection);
        await command.ExecuteNonQueryAsync();
    }
}
