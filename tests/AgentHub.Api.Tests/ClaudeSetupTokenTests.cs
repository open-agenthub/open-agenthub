using System.Text;
using System.Text.Json;
using AgentHub.Api.Models;
using AgentHub.Api.Services;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>A token from <c>claude setup-token</c> as an account (docs/claude-setup-token.md).</summary>
public sealed class ClaudeSetupTokenTests
{
    private static readonly DateOnly Today = new(2027, 1, 1);
    private static string Token(char c = 'a') => "sk-ant-oat01-" + new string(c, 80) + "-_AA";
    private static byte[] File(char c = 'a', DateOnly? until = null) => ClaudeSetupToken.Create(Token(c), until, Today);
    private static byte[] SignIn(string token) => Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { claudeAiOauth = new { accessToken = token, refreshToken = "r" } }));

    [Fact]
    public void Create_TakesATokenThatTheTerminalBroke_AndKeepsTheDate()
    {
        var token = Token();
        var file = ClaudeSetupToken.Create($"  {token[..40]}\r\n  {token[40..]}\n", new DateOnly(2027, 10, 18), Today);

        var info = ClaudeSetupToken.Read(file)!;
        Assert.Equal(new DateOnly(2027, 10, 18), info.ExpiresAt);
        Assert.Equal(ClaudeSetupToken.FingerprintOf(token), info.Fingerprint);
        Assert.Null(ClaudeSetupToken.Read(File())!.ExpiresAt);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("hello")]
    [InlineData("sk-ant-oat01-short")]
    [InlineData("sk-ant-api03-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")]
    public void Create_RefusesAnythingElse_WithoutRepeatingIt(string? pasted)
    {
        var error = Assert.Throws<ArgumentException>(() => ClaudeSetupToken.Create(pasted, null, Today));
        if (pasted?.Length > 10) Assert.DoesNotContain(pasted, error.Message);
    }

    [Fact]
    public void Create_RefusesADateThatCannotBeRight()
    {
        Assert.Throws<ArgumentException>(() => File(until: Today.AddDays(-1)));
        Assert.Throws<ArgumentException>(() => File(until: Today.AddYears(6)));
        Assert.NotNull(ClaudeSetupToken.Read(File(until: Today)));
    }

    [Fact]
    public void AFileHoldsOneKindOfLogin()
    {
        var both = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { claudeSetupToken = new { token = Token() }, claudeAiOauth = new { accessToken = "a", refreshToken = "r" } }));

        Assert.False(ClaudeSetupToken.Is(both));
        // What a pod uploads is never a setup token, alone or beside a sign-in.
        foreach (var body in new[] { both, File() })
            Assert.False(ProviderCredentialValidator.Validate(AgentKind.Claude, Encoding.UTF8.GetString(body)));
        Assert.True(ProviderCredentialValidator.Validate(AgentKind.Claude, Encoding.UTF8.GetString(SignIn("a"))));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("person:org")]
    [InlineData("own")]
    public void ASignInDuringTheSession_NeverChangesTheTokensAccount(string? key)
    {
        var set = new ProviderAccountSet();
        var account = ProviderAccountSecret.StoreToken(set, null, "Team", File());
        var identity = key is null ? null : key == "own" ? account.Identity : new ProviderAccountIdentity(key, null, null);

        var attached = ProviderAccountSecret.Attach(set, SignIn("new"), identity, account.Id);

        Assert.NotEqual(account.Id, attached.AccountId);
        Assert.Equal(File(), set.Files[account.Id]);
        Assert.Equal("Team", set.Find(account.Id)!.Label);
    }

    [Fact]
    public void Store_ReplacesOnlyAToken_AndKeepsNameAndLimit()
    {
        var set = new ProviderAccountSet();
        var first = ProviderAccountSecret.StoreToken(set, null, "Team", File());
        ProviderAccountSecret.StoreToken(set, null, "Second", File('b'));
        var login = set.Find(ProviderAccountSecret.Attach(set, SignIn("a"), new("person:org", null, null), null).AccountId)!;
        ProviderAccountSecret.MarkExhausted(set, first.Id, DateTime.UtcNow.AddHours(2), "limit");
        Assert.True(ProviderAccountSecret.MarkTokenRefused(set, first.Id, ClaudeSetupToken.FingerprintOf(Token()), DateTime.UtcNow));

        // Twice the same token would count one limit as two.
        Assert.Contains("Second", Assert.Throws<ArgumentException>(() => ProviderAccountSecret.StoreToken(set, first.Id, null, File('b'))).Message);
        Assert.Throws<ArgumentException>(() => ProviderAccountSecret.StoreToken(set, login.Id, null, File('c')));
        Assert.Throws<KeyNotFoundException>(() => ProviderAccountSecret.StoreToken(set, "missing1", null, File('c')));

        ProviderAccountSecret.StoreToken(set, first.Id, null, File('c'));
        Assert.Equal("Team", first.Label);
        Assert.Null(first.LoginRejectedAt);
        Assert.NotNull(first.ExhaustedUntil);
    }

    [Fact]
    public void ARefusalCountsOnce_AndNotForATokenThatWasReplaced()
    {
        var set = new ProviderAccountSet();
        var account = ProviderAccountSecret.StoreToken(set, null, "Team", File());
        var old = ClaudeSetupToken.FingerprintOf(Token());

        Assert.True(ProviderAccountSecret.MarkTokenRefused(set, account.Id, old, DateTime.UtcNow));
        Assert.False(ProviderAccountSecret.MarkTokenRefused(set, account.Id, old, DateTime.UtcNow));
        ProviderAccountSecret.StoreToken(set, account.Id, null, File('b'));
        Assert.False(ProviderAccountSecret.MarkTokenRefused(set, account.Id, old, DateTime.UtcNow));
        Assert.Null(account.LoginRejectedAt);
    }

    [Fact]
    public void ARefusedToken_IsSkippedForNewSessionsAndAsAWayOut()
    {
        var now = DateTime.UtcNow;
        var set = new ProviderAccountSet();
        var token = ProviderAccountSecret.StoreToken(set, null, "Team", File());
        var login = set.Find(ProviderAccountSecret.Attach(set, SignIn("a"), new("person:org", null, null), null).AccountId)!;
        Assert.Equal(token.Id, ProviderAccountSecret.ResolveId(set, null, now));

        ProviderAccountSecret.MarkTokenRefused(set, token.Id, ClaudeSetupToken.FingerprintOf(Token()), now);

        Assert.Equal(login.Id, ProviderAccountSecret.ResolveId(set, null, now));
        // A session that names it stays on it: a broken account must not hide behind another one.
        Assert.Equal(token.Id, ProviderAccountSecret.ResolveId(set, token.Id, now));
        Assert.DoesNotContain(token, set.Available(now));
        var infos = set.Accounts.Select(a => ProviderAccountInfo.From(a, now, set.Files[a.Id])).ToList();
        Assert.Null(AccountFailover.PickAlternative(infos, login.Id));
        Assert.Equal(["setup-token", null], infos.Select(i => i.Kind));
        // A sign-in that was refused is repaired by a sign-in in a session, so it stays usable.
        login.LoginRejectedAt = now;
        Assert.Contains(login, set.Available(now));
    }

    [Fact]
    public async Task TheService_StoresListsReplacesAndMarks_WithoutEverReturningTheToken()
    {
        await using var rig = await ScheduleClusterRig.Start();
        var until = DateOnly.FromDateTime(DateTime.UtcNow).AddYears(1);

        var stored = await rig.Service.StoreSetupTokenAsync("owner", null, new(Token(), "Team", until));
        var listed = Assert.Single((await rig.Service.ListProviderAccountsAsync("owner"))["Claude"]);

        Assert.Equal(("setup-token", until, "Team", false), (listed.Kind, listed.ExpiresAt, listed.Label, listed.NeedsLogin));
        Assert.DoesNotContain("sk-ant-oat", JsonSerializer.Serialize(new { stored, listed }));

        var session = new AgentHub.Api.Persistence.SessionRecord { Id = "s1", Owner = "owner", CallbackToken = "t", Agent = AgentKind.Claude, CredentialId = listed.Id };
        Assert.Equal("Team", await rig.Service.MarkSetupTokenRefusedAsync(session, ClaudeSetupToken.FingerprintOf(Token())));
        Assert.DoesNotContain(Token(), (await rig.Service.OwnerMaskAsync("owner"))("it is " + Token()));
        Assert.Null(await rig.Service.MarkSetupTokenRefusedAsync(session, ClaudeSetupToken.FingerprintOf(Token())));
        Assert.True((await rig.Service.ListProviderAccountsAsync("owner"))["Claude"].Single().NeedsLogin);

        var renamed = await rig.Service.UpdateProviderAccountAsync("owner", AgentKind.Claude, listed.Id, new UpdateProviderAccountRequest { Label = "Office" });
        Assert.Equal("setup-token", renamed!.Kind);
        await rig.Service.StoreSetupTokenAsync("owner", listed.Id, new(Token('b')));
        // The mask is kept for a minute; a token stored in that time must not wait for it.
        Assert.DoesNotContain(Token('b'), (await rig.Service.OwnerMaskAsync("owner"))("it is " + Token('b')));
        var after = (await rig.Service.ListProviderAccountsAsync("owner"))["Claude"].Single();
        Assert.Equal(("Office", false), (after.Label, after.NeedsLogin));
        Assert.Null(after.ExpiresAt);
    }
}
