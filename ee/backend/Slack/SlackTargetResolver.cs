// -----------------------------------------------------------------------------
// Open AgentHub Enterprise Edition — Slack integration.
// Part of the Enterprise Edition; NOT covered by the AGPL-3.0 license of the
// open-core. Source-available under the Open AgentHub Enterprise License
// (see ee/LICENSE); a valid subscription is required for production use.
// -----------------------------------------------------------------------------
using System.Collections.Concurrent;
using AgentHub.Api.Persistence;

namespace AgentHub.Api.Ee.Slack;

/// <summary>
/// Pure decision: which Slack conversation a session owner's notifications go to,
/// given their directory record and the configured fallback channel. No I/O — the
/// email→DM lookup is signalled via <c>lookupEmail</c> and performed by the resolver.
/// </summary>
public static class SlackTarget
{
    // Posting accepts a channel name or user id, but an interaction reports the
    // conversation id. Only stored conversation ids can be compared directly.
    public static bool IsAlias(string target) =>
        target is not ['C' or 'G' or 'D', ..] || !target.All(c => char.IsAsciiLetterUpper(c) || char.IsAsciiDigit(c));

    public static (string? channel, bool lookupEmail) Decide(AppUser? user, string? fallbackChannel)
    {
        if (user is { SlackEnabled: false }) return (null, false);                 // user opted out
        if (!string.IsNullOrWhiteSpace(user?.SlackChannelOverride))                // explicit override
            return (user!.SlackChannelOverride, false);
        if (!string.IsNullOrWhiteSpace(user?.Email)) return (null, true);          // resolve via email → DM
        return (string.IsNullOrWhiteSpace(fallbackChannel) ? null : fallbackChannel, false);
    }
}

/// <summary>Resolves the per-owner Slack conversation id (DM), caching lookups.</summary>
public interface ISlackTargetResolver
{
    Task<string?> ResolveAsync(string owner, CancellationToken ct = default);
    Task<string?> ForThreadAsync(string owner, SlackThread? thread, CancellationToken ct)
        => ResolveAsync(owner, ct);
    void Invalidate(string owner);
}

public sealed class SlackTargetResolver : ISlackTargetResolver
{
    private readonly UserDirectory _dir;
    private readonly SlackClient _slack;
    private readonly SlackOptions _opts;
    private readonly ConcurrentDictionary<string, (string Email, string Channel)> _cache = new();

    public SlackTargetResolver(UserDirectory dir, SlackClient slack, SlackOptions opts)
    { _dir = dir; _slack = slack; _opts = opts; }

    public async Task<string?> ResolveAsync(string owner, CancellationToken ct = default)
        => await ForThreadAsync(owner, null, ct);

    public async Task<string?> ForThreadAsync(string owner, SlackThread? thread, CancellationToken ct)
    {
        // Another replica may have accepted the settings change. Cache only the remote
        // email lookup, never the owner's choice to enable or redirect notifications.
        var user = await _dir.GetAsync(owner, ct);
        // Without a channel of their own, the address alone says who reads the messages. One that is not
        // confirmed, or that two accounts have, names nobody. Not the fallback channel either: these
        // messages went to one person so far and must not appear in front of everybody instead.
        if (user is not null && string.IsNullOrWhiteSpace(user.SlackChannelOverride)
            && await _dir.GetEmailProblemAsync(user, ct) is not null)
            return null;
        if (user is { SlackEnabled: true } && thread is not null && thread.Owner == owner && thread.CommandOverride is not null
            && thread.CommandOverride == (user.SlackChannelOverride ?? ""))
            return thread.Channel;
        var (channel, lookupEmail) = SlackTarget.Decide(user, _opts.Channel);

        if (lookupEmail && user?.Email is { } email)
        {
            if (_cache.TryGetValue(owner, out var cached) && cached.Email == email) return cached.Channel;
            channel = await _slack.OpenImByEmailAsync(email, ct);
            if (channel is not null) _cache[owner] = (email, channel);
        }
        return channel;
    }

    public void Invalidate(string owner) => _cache.TryRemove(owner, out _);
}
