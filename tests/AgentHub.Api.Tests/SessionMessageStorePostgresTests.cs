using AgentHub.Api.Models;
using AgentHub.Api.Services;
using AgentHub.Api.Persistence;
using Microsoft.Extensions.Configuration;
using Npgsql;
using Xunit;

namespace AgentHub.Api.Tests;

public class SessionMessageStorePostgresTests
{
    [PostgreSqlFact]
    public async Task PlainTakeLeavesSharedAndPriorityForInboxAndRacesOnlyOnce()
    {
        await using var db = await PostgresMessageDatabase.CreateAsync();
        await db.Messages.AddAsync(Message("shared") with { FromOwner = "other" });
        await db.Messages.AddAsync(Message("priority") with { Priority = true });
        await db.Messages.AddAsync(Message("first"));
        await db.Messages.AddAsync(Message("second"));
        var taken = await db.Messages.TakePlainAsync("target", 4, default);
        Assert.Equal(new[] { "first", "second" }, taken.Select(m => m.Id));
        Assert.All(taken, m => Assert.Equal(MessageDeliveryVia.NextTurn, m.DeliveredVia));
        Assert.Empty(await db.Messages.TakePlainAsync("target", 4, default));
        await db.Messages.AddAsync(Message("race"));
        var both = await Task.WhenAll(db.Messages.TakePlainAsync("target", 4, default),
            db.Messages.TakeUndeliveredAsync("target", 4, MessageDeliveryVia.Inbox));
        Assert.Equal(new[] { "priority", "race", "shared" }, both.SelectMany(x => x).Select(m => m.Id).Order());
    }

    [PostgreSqlFact]
    public async Task QueueCountsEveryWaitingMessageAndBoundsBodiesByPageAndOwner()
    {
        await using var db = await PostgresMessageDatabase.CreateAsync();
        for (int i = 0; i < 225; i++) await db.Messages.AddAsync(Message($"message-{i:D3}"));
        for (int i = 201; i < 225; i++) await db.Messages.MarkDeliveredAsync($"message-{i:D3}", MessageDeliveryVia.Injected);
        var first = await db.Messages.ListWaitingAsync("alice", "target", 0, default);
        Assert.Equal(201, first.Total);
        Assert.Equal(200, first.Rows.Count);
        Assert.All(first.Rows, row => Assert.Null(row.DeliveredAt));
        var last = await db.Messages.ListWaitingAsync("alice", "target", 200, default);
        Assert.Equal(201, last.Total);
        Assert.Equal("message-200", Assert.Single(last.Rows).Id);
        Assert.Empty((await db.Messages.ListWaitingAsync("other", "target", 0, default)).Rows);
        Assert.Null(await db.Messages.FindMessageAsync("other", "target", "message-000", default));
        Assert.NotNull(await db.Messages.FindMessageAsync("alice", "target", "message-000", default));
    }

    [PostgreSqlFact]
    public async Task TwentySlowPushesLeaveFiveConnectionPoolAvailableToInbox()
    {
        await using var db = await PostgresMessageDatabase.CreateAsync();
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Postgres:MaxPoolSize"] = "5",
            ["ConnectionStrings:Postgres"] = new NpgsqlConnectionStringBuilder(db.ConnectionString) { MaxPoolSize = 5 }.ConnectionString
        }).Build();
        var store = new PostgresSessionMessageStore(config);
        var all = Enumerable.Range(1, 20).Select(i => Message("held-" + i)).ToArray();
        foreach (var row in all) await store.AddAsync(row);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        int count = 0;
        var sends = all.Select(row => store.DeliverPendingAsync(row, async token =>
        {
            if (Interlocked.Increment(ref count) == all.Length) entered.TrySetResult();
            await release.Task.WaitAsync(token);
            return new MessageDelivery(MessageDeliveryVia.Injected);
        }, default)).ToArray();
        try
        {
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(10));
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(3));
            await store.AddAsync(Message("other"), timeout.Token);
            var taken = await store.TakeUndeliveredAsync("target", 50, MessageDeliveryVia.NextTurn, timeout.Token);
            Assert.Equal("other", Assert.Single(taken).Id);
        }
        finally
        {
            release.TrySetResult();
            await Task.WhenAll(sends);
        }
        Assert.Empty(await store.TakeUndeliveredAsync("target", 50, MessageDeliveryVia.Inbox));
    }

    [PostgreSqlFact]
    public async Task IdleRuntimeTakesOnceBeforeNextTurnClaimIsReleased()
    {
        await using var db = await PostgresMessageDatabase.CreateAsync();
        var row = Message("idle");
        await db.Messages.AddAsync(row);
        Task<IReadOnlyList<SessionMessageRecord>>? take = null;
        await db.Messages.DeliverPendingAsync(row, async token =>
        {
            take = db.Messages.TakeUndeliveredAsync("target", 10, MessageDeliveryVia.NextTurn);
            await Task.Delay(300, token);
            return new MessageDelivery(MessageDeliveryVia.NextTurn);
        }, default);
        Assert.Equal(row.Id, Assert.Single(await take!).Id);
        Assert.Empty(await db.Messages.TakeUndeliveredAsync("target", 10, MessageDeliveryVia.Inbox));
    }

    [PostgreSqlFact]
    public async Task ExpiredClaimIsRecoverableAndALateReplyCannotOverwriteTheWinner()
    {
        await using var db = await PostgresMessageDatabase.CreateAsync();
        var row = Message("expired");
        await db.Messages.AddAsync(row);
        var result = await db.Messages.DeliverPendingAsync(row, async token =>
        {
            await using var connection = new NpgsqlConnection(db.ConnectionString);
            await connection.OpenAsync(token);
            await using var expire = new NpgsqlCommand("UPDATE session_messages SET claimed_until=now()-interval '1 second'", connection);
            await expire.ExecuteNonQueryAsync(token);
            Assert.Single(await db.Messages.TakeUndeliveredAsync("target", 1, MessageDeliveryVia.Inbox, token));
            return new MessageDelivery(MessageDeliveryVia.Injected);
        }, default);
        Assert.Equal("delivery_changed", result.Reason);
        Assert.Equal(MessageDeliveryVia.Inbox, Assert.Single(await db.Messages.ListRecentAsync("target", 1)).DeliveredVia);
    }

    [PostgreSqlFact]
    public async Task Take_ReturnsOldestFirst_AndMarksDelivered()
    {
        await using var database = await PostgresMessageDatabase.CreateAsync();
        await database.Messages.AddAsync(Message("m-1", body: "first"));
        await Task.Delay(10); // created_at has finite resolution — make the ordering strict
        await database.Messages.AddAsync(Message("m-2", body: "second"));

        var taken = await database.Messages.TakeUndeliveredAsync("target", limit: 10, via: MessageDeliveryVia.Inbox);

        Assert.Equal(["m-1", "m-2"], taken.Select(m => m.Id));
        Assert.All(taken, m => Assert.NotNull(m.DeliveredAt));
        Assert.Equal("reviewer", taken[0].FromSessionId);
        Assert.Equal("proj-1", taken[0].ProjectId);
        Assert.Equal("first", taken[0].Body);

        // Delivered messages are never handed out again.
        Assert.Empty(await database.Messages.TakeUndeliveredAsync("target", limit: 10, via: MessageDeliveryVia.Inbox));
    }

    [PostgreSqlFact]
    public async Task Take_HonorsBatchLimit_RestComesNextPoll()
    {
        await using var database = await PostgresMessageDatabase.CreateAsync();
        for (var i = 0; i < 3; i++)
        {
            await database.Messages.AddAsync(Message($"m-{i}"));
            await Task.Delay(5);
        }

        var first = await database.Messages.TakeUndeliveredAsync("target", limit: 2, via: MessageDeliveryVia.Inbox);
        var second = await database.Messages.TakeUndeliveredAsync("target", limit: 2, via: MessageDeliveryVia.Inbox);

        Assert.Equal(["m-0", "m-1"], first.Select(m => m.Id));
        Assert.Equal(["m-2"], second.Select(m => m.Id));
    }

    [PostgreSqlFact]
    public async Task Take_IsScopedToTheTargetSession()
    {
        await using var database = await PostgresMessageDatabase.CreateAsync();
        await database.Messages.AddAsync(Message("mine"));
        await database.Messages.AddAsync(Message("other", to: "someone-else"));

        var taken = await database.Messages.TakeUndeliveredAsync("target", limit: 10, via: MessageDeliveryVia.Inbox);

        Assert.Equal(["mine"], taken.Select(m => m.Id));
    }

    [PostgreSqlFact]
    public async Task ListRecent_ShowsDeliveredAndUndelivered_NewestFirst()
    {
        await using var database = await PostgresMessageDatabase.CreateAsync();
        await database.Messages.AddAsync(Message("m-1"));
        await Task.Delay(10);
        await database.Messages.AddAsync(Message("m-2", from: null)); // external sender
        await database.Messages.TakeUndeliveredAsync("target", limit: 1, via: MessageDeliveryVia.Inbox); // delivers m-1

        var recent = await database.Messages.ListRecentAsync("target", limit: 10);

        Assert.Equal(["m-2", "m-1"], recent.Select(m => m.Id));
        Assert.Null(recent[0].DeliveredAt);
        Assert.Null(recent[0].FromSessionId);
        Assert.NotNull(recent[1].DeliveredAt);
    }

    [PostgreSqlFact]
    public async Task SessionDescription_RoundTrips_AndClears()
    {
        await using var database = await PostgresMessageDatabase.CreateAsync();
        var record = new SessionRecord
        {
            Id = "s-1",
            Owner = "alice",
            Title = "Reviewer",
            Description = "Reviews merge requests of this project.",
            Mode = SessionMode.Interactive,
            AgentSessionId = "agent-1",
            CallbackToken = "tok-1"
        };

        await database.Sessions.UpsertAsync(record);
        var read = await database.Sessions.GetAsync("alice", "s-1");

        Assert.NotNull(read);
        Assert.Equal("Reviews merge requests of this project.", read!.Description);

        read.Description = null;
        await database.Sessions.UpsertAsync(read);

        Assert.Null((await database.Sessions.GetAsync("alice", "s-1"))!.Description);
    }

    [PostgreSqlFact]
    public async Task Page_IsOwnerBound_StableAcrossTiesAndArrivals_AndNeverAcknowledges()
    {
        await using var database = await PostgresMessageDatabase.CreateAsync();
        var at = new DateTime(2026, 1, 1, 0, 0, 0, DateTimeKind.Utc);
        foreach (var id in new[] { "a", "b", "c", "foreign" })
            await database.Messages.AddAsync(new SessionMessageRecord
            {
                Id = id, Owner = id == "foreign" ? "bob" : "alice",
                ToSessionId = "target", Body = id, CreatedAt = at
            });
        var first = await database.Messages.ListPageAsync("alice", "target", null, 2);
        Assert.Equal(["c", "b"], first.Select(m => m.Id));
        Assert.True(MessagePageCursor.TryParse(MessagePageCursor.Encode(first[^1]), out var cursor));
        await database.Messages.AddAsync(new SessionMessageRecord
        {
            Id = "new", Owner = "alice", ToSessionId = "target", Body = "new", CreatedAt = at.AddSeconds(1)
        });
        var second = await database.Messages.ListPageAsync("alice", "target", cursor, 2);
        Assert.Equal("a", Assert.Single(second).Id);
        Assert.All(first.Concat(second), m => Assert.Null(m.DeliveredAt));
        Assert.Equal(5, (await database.Messages.TakeUndeliveredAsync("target", 10, via: MessageDeliveryVia.Inbox)).Count);
        Assert.Empty(await database.Messages.ListPageAsync("alice", "other", null, 2));
    }

    private static SessionMessageRecord Message(string id, string? from = "reviewer",
        string to = "target", string body = "please review MR 42") => new()
    {
        Id = id,
        ProjectId = "proj-1",
        FromSessionId = from,
        ToSessionId = to,
        Owner = "alice",
        Body = body
    };
}

internal sealed class PostgresMessageDatabase : IAsyncDisposable
{
    private readonly string _baseConnectionString;
    private readonly string _schema;

    private PostgresMessageDatabase(string baseConnectionString, string schema,
        PostgresSessionMessageStore messages, PostgresSessionStore sessions, string connectionString)
    {
        _baseConnectionString = baseConnectionString;
        _schema = schema;
        Messages = messages;
        Sessions = sessions;
        ConnectionString = connectionString;
    }

    public PostgresSessionMessageStore Messages { get; }
    public PostgresSessionStore Sessions { get; }
    /// <summary>Scoped to this test's schema, for raw SQL a test needs beside the stores.</summary>
    public string ConnectionString { get; }

    public static async Task<PostgresMessageDatabase> CreateAsync()
    {
        var baseConnectionString = Environment.GetEnvironmentVariable(
            PostgreSqlFactAttribute.ConnectionStringEnvironmentVariable);
        if (string.IsNullOrWhiteSpace(baseConnectionString))
        {
            throw new InvalidOperationException(
                $"{PostgreSqlFactAttribute.ConnectionStringEnvironmentVariable} is required.");
        }

        var schema = $"messages_test_{Guid.NewGuid():N}";
        await using (var connection = new NpgsqlConnection(baseConnectionString))
        {
            await connection.OpenAsync();
            await using var command = new NpgsqlCommand($"CREATE SCHEMA \"{schema}\"", connection);
            await command.ExecuteNonQueryAsync();
        }

        var builder = new NpgsqlConnectionStringBuilder(baseConnectionString) { SearchPath = schema };
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["ConnectionStrings:Postgres"] = builder.ConnectionString
            })
            .Build();
        var messages = new PostgresSessionMessageStore(configuration);
        var sessions = new PostgresSessionStore(configuration);

        try
        {
            await messages.InitializeAsync();
            await sessions.InitializeAsync();
            return new PostgresMessageDatabase(baseConnectionString, schema, messages, sessions, builder.ConnectionString);
        }
        catch
        {
            await DropSchemaAsync(baseConnectionString, schema);
            throw;
        }
    }

    public ValueTask DisposeAsync() => new(DropSchemaAsync(_baseConnectionString, _schema));

    private static async Task DropSchemaAsync(string connectionString, string schema)
    {
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand($"DROP SCHEMA IF EXISTS \"{schema}\" CASCADE", connection);
        await command.ExecuteNonQueryAsync();
    }
}
