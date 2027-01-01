using System.Net;
using System.Security.Claims;
using AgentHub.Api.Auth;
using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Ee.Slack;
using AgentHub.Api.Persistence;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace AgentHub.Api.Tests;

public class ConfirmedAddressTests
{
    private const string Address = "person@example.com";

    [Theory]
    [InlineData("true", true)]
    [InlineData("True", true)]
    [InlineData("false", false)]
    [InlineData("False", false)]
    [InlineData("", null)]
    [InlineData("unsure", null)]
    [InlineData(null, null)]
    public void TheClaimIsReadAsBooleanOrText(string? value, bool? expected)
    {
        var identity = new ClaimsIdentity([new Claim("email", Address)]);
        if (value is not null) identity.AddClaim(new Claim("email_verified", value));
        Assert.Equal((Address, expected), EmailClaims.Read(new ClaimsPrincipal(identity)));
    }

    [Theory]
    [InlineData("person", Address, true, Address, null)]
    [InlineData("person", Address, true, "PERSON@example.com", null)]
    [InlineData("person", Address, null, Address, "address")]
    [InlineData("person", Address, false, Address, "name")]
    [InlineData("person", "other@example.com", true, Address, "name")]
    [InlineData(Address, null, null, Address, null)]
    [InlineData("person", Address, null, "person", null)]
    public void TheDialogIsToldHowATypedAddressFoundThePerson(
        string owner, string? email, bool? verified, string query, string? expected)
        => Assert.Equal(expected, ShareRecipientView.Of(
            new AppUser(owner, email, null, true, null, EmailVerified: verified), query).FoundBy);

    [PostgreSqlFact]
    public async Task TheStateBelongsToTheAddress()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        var users = new UserDirectory(database.Configuration);
        async Task<bool?> State() => (await users.GetAsync("person"))!.EmailVerified;

        await users.RecordLoginAsync("person", Address, null, false);
        Assert.False(await State());
        await users.RecordLoginAsync("person", "Person@example.com", null);
        Assert.False(await State());
        await users.RecordLoginAsync("person", null, null, true);
        Assert.False(await State());
        Assert.Equal("Person@example.com", (await users.GetAsync("person"))!.Email);
        await users.RecordLoginAsync("person", Address, null, true);
        Assert.True(await State());
        await users.RecordLoginAsync("person", "new@example.com", null);
        Assert.Null(await State());
        Assert.Null(Assert.Single(await users.ListAsync()).EmailVerified);
    }

    [PostgreSqlTheory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task AStateDoesNotMoveToAnAddressAnOlderHubWrote(bool state)
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        var users = new UserDirectory(database.Configuration);
        async Task<bool?> State() => (await users.GetAsync("person"))!.EmailVerified;
        await users.RecordLoginAsync("person", Address, null, state);
        await OlderHubAsync(database, "person", "second@example.com");

        // Before any new sign-in, on every way to read it.
        Assert.Null(await State());
        Assert.Null(Assert.Single(await users.ListAsync()).EmailVerified);
        Assert.Null(Assert.Single(await users.SearchAsync("person", 10)).EmailVerified);
        Assert.Null(Assert.Single(await users.FindShareRecipientsAsync("owner", "second@example.com", true)).EmailVerified);
        Assert.Equal("person", (await users.GetUniqueByEmailAsync("second@example.com"))!.Owner);

        await users.RecordLoginAsync("person", null, null);
        Assert.Null(await State());
        await users.RecordLoginAsync("person", "second@example.com", null);
        Assert.Null(await State());

        // The same state again, now said about the new address.
        await users.RecordLoginAsync("person", "Second@example.com", null, state);
        Assert.Equal(state, await State());
        await OlderHubAsync(database, "person", "third@example.com");
        await users.RecordLoginAsync("person", "third@example.com", null, !state);
        Assert.Equal(!state, await State());

        // An older hub that repeats the address leaves its state alone.
        await OlderHubAsync(database, "person", "third@example.com");
        Assert.Equal(!state, await State());
    }

    [PostgreSqlFact]
    public async Task AStaleConfirmationDoesNotWin()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        var users = new UserDirectory(database.Configuration);
        await users.RecordLoginAsync("moved", "before@example.com", null, true);
        await OlderHubAsync(database, "moved", Address);
        await users.RecordLoginAsync("silent", Address, null);
        Assert.Null(await users.GetUniqueByEmailAsync(Address));
        Assert.Equal(2, (await users.FindShareRecipientsAsync("owner", Address, true)).Count);
        await users.RecordLoginAsync("confirmed", Address, null, true);
        Assert.Equal("confirmed", (await users.GetUniqueByEmailAsync(Address))!.Owner);
    }

    /// <summary>The statement of 1.48.0, word for word: it does not know the state.</summary>
    private static async Task OlderHubAsync(PostgresSharingDatabase database, string owner, string email)
    {
        await using var source = Npgsql.NpgsqlDataSource.Create(database.Configuration.GetConnectionString("Postgres")!);
        await using var command = source.CreateCommand("""
            INSERT INTO app_users (owner, email, display_name)
            VALUES (@o, @e, @d)
            ON CONFLICT (owner) DO UPDATE SET
                email = COALESCE(EXCLUDED.email, app_users.email),
                display_name = COALESCE(EXCLUDED.display_name, app_users.display_name),
                updated_at = now();
            """);
        command.Parameters.AddWithValue("o", owner);
        command.Parameters.AddWithValue("e", email);
        command.Parameters.AddWithValue("d", DBNull.Value);
        await command.ExecuteNonQueryAsync();
    }

    [PostgreSqlFact]
    public async Task OnlyAnAddressThatIsNotReportedUnconfirmedFindsSomebody()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        var users = new UserDirectory(database.Configuration);
        await users.RecordLoginAsync("first", Address, "First", false);
        Assert.Empty(await users.FindShareRecipientsAsync("owner", Address, true));
        Assert.Equal("first", Assert.Single(await users.FindShareRecipientsAsync("owner", "first", true)).Owner);
        Assert.Null(await users.GetUniqueByEmailAsync(Address));

        // Not counted, so it does not make the address of the second account ambiguous.
        await users.RecordLoginAsync("second", Address, "Second");
        Assert.Equal("second", (await users.GetUniqueByEmailAsync(Address))!.Owner);
        Assert.Equal("second", Assert.Single(await users.FindShareRecipientsAsync("owner", Address, true)).Owner);
        Assert.Equal("unconfirmed", await users.GetEmailProblemAsync((await users.GetAsync("first"))!));
        Assert.Null(await users.GetEmailProblemAsync((await users.GetAsync("second"))!));

        // Two unknown ones leave it open.
        await users.RecordLoginAsync("third", Address, "Third");
        Assert.Null(await users.GetUniqueByEmailAsync(Address));
        Assert.Equal("shared", await users.GetEmailProblemAsync((await users.GetAsync("second"))!));
        Assert.Equal(2, (await users.FindShareRecipientsAsync("owner", Address, true)).Count);
    }

    [PostgreSqlTheory]
    [InlineData("a-old", "b-current")]
    [InlineData("b-old", "a-current")]
    public async Task AConfirmedAddressWinsOverAnUnknownOne(string old, string current)
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        var users = new UserDirectory(database.Configuration);
        await users.RecordLoginAsync(old, Address, null);
        await users.RecordLoginAsync(current, Address, null, true);
        await users.RecordLoginAsync("other-old", Address, null);

        Assert.Equal(current, (await users.GetUniqueByEmailAsync(Address))!.Owner);
        Assert.Equal(current, Assert.Single(await users.FindShareRecipientsAsync("owner", Address, true)).Owner);
        Assert.Null(await users.GetEmailProblemAsync((await users.GetAsync(current))!));
        Assert.Equal("shared", await users.GetEmailProblemAsync((await users.GetAsync(old))!));
        Assert.Equal(old, Assert.Single(await users.FindShareRecipientsAsync("owner", old, true)).Owner);

        // A second confirmed one leaves it open again.
        await users.RecordLoginAsync(old, Address, null, true);
        Assert.Null(await users.GetUniqueByEmailAsync(Address));
        Assert.Equal("shared", await users.GetEmailProblemAsync((await users.GetAsync(current))!));
    }

    [PostgreSqlFact]
    public async Task OnlyAnUnconfirmedAddressStopsDirectMessages()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        var users = new UserDirectory(database.Configuration);
        var slack = new Slack();
        var options = new SlackOptions { BotToken = "proof", Channel = "CEVERYBODY" };
        var targets = new SlackTargetResolver(users,
            new SlackClient(slack, options, NullLogger<SlackClient>.Instance), options);

        await users.RecordLoginAsync("person", Address, null);
        Assert.Equal("D0DIRECT", await targets.ResolveAsync("person"));

        // The first answer is cached; the check must come before it. Nor does the common channel step in.
        var lookups = slack.Requests;
        await users.RecordLoginAsync("person", Address, null, false);
        Assert.Null(await targets.ResolveAsync("person"));
        var thread = new SlackThread("s1", "D0DIRECT", "1.1", "person", CommandOverride: "");
        Assert.Null(await targets.ForThreadAsync("person", thread, default));

        await users.RecordLoginAsync("person", Address, null, true);
        Assert.Equal("D0DIRECT", await targets.ForThreadAsync("person", thread, default));
        await users.RecordLoginAsync("other", Address, null);
        Assert.Equal(lookups, slack.Requests);
        Assert.Equal("D0DIRECT", await targets.ResolveAsync("person"));
        Assert.Equal("D0DIRECT", await targets.ResolveAsync("other"));

        await users.SetSlackPrefsAsync("person", true, "COWN");
        Assert.Equal("COWN", await targets.ResolveAsync("person"));
        Assert.Equal("CEVERYBODY", await targets.ResolveAsync("nobody"));
    }

    private sealed class Slack : HttpMessageHandler, IHttpClientFactory
    {
        public int Requests { get; private set; }
        public HttpClient CreateClient(string name) => new(this, disposeHandler: false);

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Requests++;
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("""{"ok":true,"user":{"id":"U1"},"channel":{"id":"D0DIRECT"}}""")
            });
        }
    }
}
