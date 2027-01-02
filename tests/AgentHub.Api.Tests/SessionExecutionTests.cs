using System.Text.Json;
using AgentHub.Api.Controllers;
using AgentHub.Api.Models;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using Microsoft.Extensions.Configuration;
using Npgsql;
using Xunit;
using k8s;
using Microsoft.Extensions.Logging.Abstractions;

namespace AgentHub.Api.Tests;

public class SessionExecutionTests
{
    [Fact]
    public void TargetAccountAdmissionNeverFallsBackToAnExhaustedOrRejectedDefault()
    {
        var now = DateTime.UtcNow;
        var accounts = new ProviderAccountSet();
        accounts.Accounts.Add(new() { Id = "default", IsDefault = true, ExhaustedUntil = now.AddHours(1) });
        accounts.Accounts.Add(new() { Id = "rejected", LoginRejectedAt = now });
        accounts.Accounts.Add(new() { Id = "usable" });
        Assert.Equal("usable", ProviderSwitchCredentials.SelectAccount(accounts, null, now));
        Assert.Null(ProviderSwitchCredentials.SelectAccount(accounts, "default", now));
        Assert.Null(ProviderSwitchCredentials.SelectAccount(accounts, "rejected", now));
        accounts.Accounts.RemoveAt(2);
        Assert.Null(ProviderSwitchCredentials.SelectAccount(accounts, null, now));
    }

    [Fact]
    public void NativeFloorAdmitsBoundedMultilingualHandoverWithoutOptionalWindowMetadata()
    {
        foreach (var agent in new[] { AgentKind.Claude, AgentKind.Codex })
        {
            var capacity = ProviderHandoverCapacity.Check(agent, AgentAuthMode.Subscription, new string('界', 16_000), null);
            Assert.Equal(100_000, capacity.WindowTokens);
            Assert.Equal(48_000, capacity.InputUpperBound);
            Assert.Equal("native-minimum", capacity.Source);
            Assert.Throws<InvalidOperationException>(() => ProviderHandoverCapacity.Check(agent, AgentAuthMode.Subscription, "task", 1000));
            Assert.Throws<InvalidOperationException>(() => ProviderHandoverCapacity.Check(agent, AgentAuthMode.CustomEndpoint, "task", null));
            Assert.Equal("reported", ProviderHandoverCapacity.Check(agent, AgentAuthMode.CustomEndpoint, "task", 200_000).Source);
        }
    }

    [Fact]
    public void PreviewRetainsInstructionsReferencesAndReportsUnknownCapacity()
    {
        var result = HandoverPreviewBuilder.Build(new(AgentKind.Codex, "/keep instructions verbatim", "finish work",
            References: ["src/file.cs:12", "https://example.com/spec"]));
        Assert.Contains("/keep instructions verbatim", result.Text);
        Assert.Contains("src/file.cs:12", result.Text);
        Assert.Contains("Omitted:", result.Text);
        Assert.Contains("coverage is unknown", result.Text);
        Assert.Equal("unknown", result.Capacity);
        Assert.False(result.SwitchingAvailable);
        Assert.False(result.Text.StartsWith('/'));
        Assert.Equal(result.Text.Length, result.Characters);
        Assert.Throws<ArgumentException>(() => HandoverPreviewBuilder.Build(new(AgentKind.Codex, new string('a', 16000), "work")));
        Assert.Throws<ArgumentException>(() => HandoverPreviewBuilder.Build(new(AgentKind.Claude, "\u001b[2J", "work")));
        Assert.Throws<ArgumentException>(() => HandoverPreviewBuilder.Build(new(AgentKind.OpenCode, "instructions", "work")));
    }

    [Fact]
    public void CompositeIdentityTracksActiveProjectionAndHistoryRemainsBounded()
    {
        var execution = new SessionExecution(1, AgentKind.Codex, "native", null, "transcript", "state", false);
        var history = new ExecutionHistory(execution, [new("user", "old", null)], false, "");
        var first = ExecutionConversation.Compose(history, [new("assistant", "new", null) { SourceId = "projection-a" }]);
        var next = ExecutionConversation.Compose(history, [new("assistant", "new", null) { SourceId = "projection-b" }]);
        Assert.Equal("old", first[0].Text);
        Assert.Contains(first, e => e.Role == "boundary" && e.Generation == 1);
        Assert.NotEqual(ConversationPage.FromEntries("s", "Running", first, 0, 10).ConversationId,
            ConversationPage.FromEntries("s", "Running", next, 0, 10).ConversationId);
        var bounded = ExecutionConversation.Compose(history,
            Enumerable.Range(0, 6000).Select(i => new TranscriptEntry("assistant", "entry " + i, null)).ToArray());
        Assert.Contains("omitted", bounded[0].Text);
        Assert.Equal("entry 5999", bounded[^1].Text);
        Assert.True(bounded.Count <= 5001);
    }

    [Fact]
    public async Task SingleExecutionRetainsUnboundedNativePagingPastCombinedViewLimits()
    {
        var config = new ConfigurationBuilder().Build();
        var service = new KubernetesSessionService(config, null!, null!, null!, null!, null!, null!, null!, null!, null!,
            null!, null!, NullLogger<KubernetesSessionService>.Instance,
            cluster: new Kubernetes(new KubernetesClientConfiguration { Host = "http://127.0.0.1:1" }),
            executions: new LegacyExecution());
        var entries = Enumerable.Range(0, 12_000).Select(i => new TranscriptEntry("user", i + new string('x', 100), null)).ToArray();
        Assert.True(entries.Sum(e => e.Text.Length) > PostgresSessionExecutionStore.MaxHistoryChars);
        Assert.Same(entries, await service.ComposeExecutionHistoryAsync("alice", "s", entries));
        var offset = 0;
        while (offset < entries.Length)
        {
            var page = await SessionTranscripts.PageAsync(service, "alice", "s", "Running", offset, 500,
                default, _ => Task.FromResult<IReadOnlyList<TranscriptEntry>?>(entries));
            Assert.Equal(entries.Length, page.Length);
            Assert.Equal(entries[offset], page.Entries[0]);
            Assert.DoesNotContain(page.Entries, e => e.Role == "boundary");
            Assert.True(page.NextOffset > offset);
            offset = page.NextOffset;
        }
        Assert.Equal(entries.Length, offset);
        var recent = await SessionTranscripts.PageAsync(service, "alice", "s", "Running", -1, 40,
            default, _ => Task.FromResult<IReadOnlyList<TranscriptEntry>?>(entries));
        Assert.Equal(entries[^1], recent.Entries[^1]);
        Assert.Equal(11_960, recent.Offset);
    }

    private sealed class LegacyExecution : ISessionExecutionStore
    {
        public Task InitializeAsync(CancellationToken ct = default) => Task.CompletedTask;
        public Task<ExecutionHistory?> ReadAsync(string owner, string id, CancellationToken ct = default) =>
            Task.FromResult<ExecutionHistory?>(new(new(0, AgentKind.OpenCode, "native", null, "legacy", "legacy", false), [], false, ""));
        public Task<SessionExecution?> EnsureLegacyAsync(string owner, string id, CancellationToken ct = default) => throw new NotSupportedException();
        public Task SaveTranscriptAsync(string owner, string id, long generation, string jsonl, CancellationToken ct = default) => throw new NotSupportedException();
        public Task AdvanceAsync(string owner, string id, long expectedGeneration, AgentKind agent, string nativeId,
            string? credentialId, IReadOnlyList<TranscriptEntry> finalEntries, CancellationToken ct = default) => throw new NotSupportedException();
    }

    private sealed record PreviousExtra(WorkspaceView? View, WorkspaceExtraEntry[]? Before, WorkspaceExtraEntry[]? After);

    [Fact]
    public void ProviderSwitchKeepsCallIdsInTheWorkspaceAcrossVersions()
    {
        var view = new WorkspaceView("tool", "shown");
        var entry = new TranscriptEntry("tool", "call", null) { CallId = "pair", View = view };
        var progress = new ProviderSwitchProgress("pending").WithSource([entry]);
        Assert.DoesNotContain("CallId", JsonSerializer.Serialize(progress.SourceEntries));
        var restored = JsonSerializer.Deserialize<ProviderSwitchProgress>(JsonSerializer.Serialize(progress))!;
        Assert.Equal("pair", Assert.Single(restored.Source()!).CallId);
        var previous = JsonSerializer.Deserialize<PreviousExtra>(JsonSerializer.Serialize(Assert.Single(progress.SourceWorkspace!)))!;
        Assert.Equal(view, previous.View);
        var extra = JsonSerializer.Deserialize<WorkspaceExtra>(JsonSerializer.Serialize(previous))!;
        Assert.Null(extra.CallId);
        Assert.DoesNotContain("CallId", JsonSerializer.Serialize(extra));
        Assert.Equal(view, Assert.Single(StoredTranscript.Join(progress.SourceEntries!, [extra])).View);
    }

    [PostgreSqlFact]
    public async Task ASealedHistoryPrintsTheTextItPrintedBefore()
    {
        var connectionString = Environment.GetEnvironmentVariable("AGENTHUB_TEST_POSTGRES_CONNECTION_STRING")!;
        var schema = "execution_" + Guid.NewGuid().ToString("N");
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync();
        await using (var create = new NpgsqlCommand($"CREATE SCHEMA {schema}", connection)) await create.ExecuteNonQueryAsync();
        try
        {
            var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string,string?>
            {
                ["ConnectionStrings:Postgres"] = new NpgsqlConnectionStringBuilder(connectionString) { SearchPath = schema, Pooling = false }.ConnectionString
            }).Build();
            var sessions = new PostgresSessionStore(config);
            var store = new PostgresSessionExecutionStore(config);
            await sessions.InitializeAsync(); await store.InitializeAsync();
            await sessions.UpsertAsync(new SessionRecord { Id = "s", Owner = "alice", CallbackToken = "synthetic", AgentSessionId = "same-id" });
            await store.EnsureLegacyAsync("alice", "s");
            var entries = NativeTranscript.Parse(File.ReadAllText(Path.Join(AppContext.BaseDirectory, "Fixtures", "claude-own-messages.jsonl")));
            var before = NativeTranscript.Render(entries);

            await store.AdvanceAsync("alice", "s", 0, AgentKind.Codex, "next-id", null, entries);
            var history = (await store.ReadAsync("alice", "s"))!;
            var after = NativeTranscript.Render(ExecutionConversation.Compose(history, [new TranscriptEntry("assistant", "New answer", null)]));

            // A caller at the old end gets everything that came since, the new answer included.
            Assert.StartsWith(before, after);
            Assert.Contains("New answer", after[before.Length..]);
            // The browser still gets every note, in its place.
            static (string, string, string?) Seen(TranscriptEntry entry) => entry.ForWorkspace() is var shown ? (shown.Role, shown.Text, shown.Notice?.Kind) : default;
            Assert.Equal(entries.Select(Seen), history.Previous.Select(Seen));

            var calls = entries.Where(e => e.CallId != null).Select(e => e.CallId).ToArray();
            Assert.NotEmpty(calls);
            Assert.Equal(calls, history.Previous.Where(e => e.CallId != null).Select(e => e.CallId));

            // Release 1.41 selects this column only, and inserts four values without naming any.
            var recorded = File.ReadLines(Path.Join(AppContext.BaseDirectory, "Fixtures", "claude-1.41.0.jsonl")).First();
            var rows = System.Text.Json.Nodes.JsonNode.Parse(recorded)!["rows"]!.AsArray().Select(row => System.Text.Json.Nodes.JsonNode.Parse((string)row!)!).ToList();
            var found = new List<System.Text.Json.Nodes.JsonNode>();
            await using (var select = new NpgsqlCommand($"SELECT entry::text FROM {schema}.session_execution_entries WHERE session_id='s' AND generation=0 ORDER BY ordinal", connection))
            await using (var reader = await select.ExecuteReaderAsync())
                while (await reader.ReadAsync()) found.Add(System.Text.Json.Nodes.JsonNode.Parse(reader.GetString(0))!);
            Assert.All(found, row => Assert.DoesNotContain("CallId", row.ToJsonString()));
            Assert.Equal(rows.Count, found.Count);
            Assert.All(rows.Zip(found), pair => Assert.True(System.Text.Json.Nodes.JsonNode.DeepEquals(pair.First, pair.Second), pair.Second.ToJsonString()));
            await using (var insert = new NpgsqlCommand($"INSERT INTO {schema}.session_execution_entries VALUES ('s',0,9999,'{{\"Role\":\"user\",\"Text\":\"from 1.41\"}}')", connection))
                await insert.ExecuteNonQueryAsync();
            Assert.Equal("from 1.41", (await store.ReadAsync("alice", "s"))!.Previous[^1].Text);
        }
        finally
        {
            await using var drop = new NpgsqlCommand($"DROP SCHEMA {schema} CASCADE", connection);
            await drop.ExecuteNonQueryAsync();
        }
    }

    [PostgreSqlFact]
    public async Task DurableExecutionAdvanceIsAtomicScopedAndRejectsLateWrites()
    {
        var connectionString = Environment.GetEnvironmentVariable("AGENTHUB_TEST_POSTGRES_CONNECTION_STRING")!;
        var schema = "execution_" + Guid.NewGuid().ToString("N");
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync();
        await using (var create = new NpgsqlCommand($"CREATE SCHEMA {schema}", connection)) await create.ExecuteNonQueryAsync();
        try
        {
            var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string,string?>
            {
                ["ConnectionStrings:Postgres"] = new NpgsqlConnectionStringBuilder(connectionString) { SearchPath = schema, Pooling = false }.ConnectionString
            }).Build();
            var sessions = new PostgresSessionStore(config);
            var store = new PostgresSessionExecutionStore(config);
            await sessions.InitializeAsync(); await store.InitializeAsync();
            await sessions.UpsertAsync(new SessionRecord { Id = "s", Owner = "alice", CallbackToken = "synthetic", AgentSessionId = "same-id" });
            var initial = await store.EnsureLegacyAsync("alice", "s");
            Assert.Equal(0, initial!.Generation);
            Assert.EndsWith("/claude-state.tgz", initial.StateKey);
            Assert.StartsWith("sessions/u-", initial.StateKey);
            Assert.Null(await store.ReadAsync("bob", "s"));
            await Assert.ThrowsAsync<KeyNotFoundException>(() => store.AdvanceAsync("bob", "s", 0, AgentKind.Codex, "same-id", null, []));
            var attempts = await Task.WhenAll(Enumerable.Range(0, 2).Select(async _ =>
            {
                try { await store.AdvanceAsync("alice", "s", 0, AgentKind.Codex, "same-id", "account-ref", [new("user", "old", null)]); return true; }
                catch (InvalidOperationException) { return false; }
            }));
            Assert.Single(attempts, x => x);
            await Assert.ThrowsAsync<InvalidOperationException>(() => store.SaveTranscriptAsync("alice", "s", 0, "late"));
            await store.SaveTranscriptAsync("alice", "s", 1, "native-current");
            var restored = await new PostgresSessionExecutionStore(config).ReadAsync("alice", "s");
            Assert.Equal(1, restored!.Current.Generation);
            Assert.Equal("old", restored.Previous.Single().Text);
            Assert.Equal(0, restored.Previous.Single().Generation);
            Assert.Equal("native-current", restored.CurrentTranscript);
            Assert.Contains("/executions/1/", restored.Current.TranscriptKey);
            await store.AdvanceAsync("alice", "s", 1, AgentKind.Claude, "same-id", null, [new("assistant", "second", null)]);
            var returned = await store.ReadAsync("alice", "s");
            Assert.Equal(2, returned!.Current.Generation);
            Assert.Equal("Provider execution: Codex", returned.Previous[1].Text);
            Assert.NotEqual(initial.StateKey, returned.Current.StateKey);
            await sessions.DeleteAsync("s");
            Assert.Null(await store.ReadAsync("alice", "s"));
            await using var count = new NpgsqlCommand($"SELECT count(*) FROM {schema}.session_execution_entries", connection);
            Assert.Equal(0L, await count.ExecuteScalarAsync());
        }
        finally { await using var drop = new NpgsqlCommand($"DROP SCHEMA {schema} CASCADE", connection); await drop.ExecuteNonQueryAsync(); }
    }
}
