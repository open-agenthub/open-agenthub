// -----------------------------------------------------------------------------
// Open AgentHub Enterprise Edition — Session sharing.
// Part of the Enterprise Edition; NOT covered by the AGPL-3.0 license of the
// open-core. Source-available under the Open AgentHub Enterprise License
// (see ee/LICENSE); a valid subscription is required for production use.
// -----------------------------------------------------------------------------
using System.Collections.Concurrent;
using System.Text.Json;
using AgentHub.Api.Ee.Slack;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;

namespace AgentHub.Api.Ee.Sharing;

/// <summary>
/// Copies as a direct message of the bot. Never in a channel, also not in the one a person chose for their own
/// sessions: others can read that. Slack knows the person by the address only, so the address decides here, and a
/// copy needs a confirmed one (docs/confirmed-addresses.md).
/// </summary>
public sealed class SharedSlackChat(SlackOptions options, SlackClient slack, UserDirectory users, IConfiguration configuration) : ISharedChat
{
    public string Name => SlackDecisionRelay.Platform;
    // Without replies the buttons would do nothing, the one that turns the messages off included.
    public bool Enabled => options.CanReceive;
    // Slack refuses a section over 3000 characters.
    public int MaxLength => 3000;
    public bool OneThread => true;
    public string ReplyHint => "↩️ Reply in the thread of this message to answer in your own words.";
    public string AnswerHint => "Reply in the thread of this message to answer.";
    public string Encode(string text) => SlackSocketModeService.Escape(text);

    // Slack limits lookups to about 50 a minute, and a long answer for several people asks for each part. An answer
    // from the chat always asks again.
    public TimeSpan Remember { get; set; } = TimeSpan.FromSeconds(30);
    private readonly ConcurrentDictionary<string, (SlackPerson Person, DateTime Until)> _people = new(StringComparer.OrdinalIgnoreCase);
    // The conversation between the bot and a person never changes.
    private readonly ConcurrentDictionary<string, string> _conversations = new(StringComparer.Ordinal);

    private async Task<SlackPerson> PersonAsync(string address, bool again, bool wait, CancellationToken ct)
    {
        if (!again && _people.TryGetValue(address, out var known) && known.Until > DateTime.UtcNow) return known.Person;
        var person = await slack.FindPersonAsync(address, wait, ct);
        if (_people.Count > 10_000) _people.Clear();
        if (person.Id is not null) _people[address] = (person, DateTime.UtcNow + Remember);
        else _people.TryRemove(address, out _);
        return person;
    }

    private async Task<string?> ConversationAsync(string? address, string? sender, CancellationToken ct)
    {
        if (address is null) return null;
        // A copy can wait for Slack. Whoever answers is waiting, and so are the events behind theirs.
        var wait = sender is null;
        var person = await PersonAsync(address, !wait, wait, ct);
        // Not the same as "no such person": whoever replied is asked to try again.
        if (person.Failed) throw new HttpRequestException("Slack did not say who has the address");
        if (person.Id is not { } id || sender is not null && sender != id) return null;
        if (_conversations.TryGetValue(id, out var known)) return known;
        if (await slack.OpenImAsync(id, ct, wait) is not { } conversation) return null;
        if (_conversations.Count > 10_000) _conversations.Clear();
        return _conversations[id] = conversation;
    }

    public Task<string?> OpenAsync(SharedTarget target, CancellationToken ct) => ConversationAsync(target.Address, null, ct);

    public async Task<bool> ReachesAsync(SharedTarget target, string? sender, CancellationToken ct) =>
        await ConversationAsync(target.Address, sender, ct) == target.Chat;

    public async Task<string?> SendAsync(SharedTarget target, string text, int? options, string? first, Func<Task<bool>> current, CancellationToken ct)
    {
        if (!await current()) return null;
        if (options is not { } count) return await slack.PostMessageAsync(target.Chat, text, first, ct, current);
        static object Button(string label, string action) => new
        {
            type = "button", text = new { type = "plain_text", text = label }, action_id = SharedChatRelay.Action + action
        };
        object[] blocks =
        [
            new { type = "section", text = new { type = "mrkdwn", text } },
            new
            {
                type = "actions",
                elements = Enumerable.Range(0, count).Select(i => Button($"Option {i + 1}", $"{i}"))
                    .Append(Button("Turn off messages", SharedChatRelay.Off)).ToArray()
            }
        ];
        return await slack.PostBlocksAsync(target.Chat, text, blocks, null, ct, current);
    }

    public async Task EditAsync(SharedTarget target, string message, string text, Func<Task<bool>> current, CancellationToken ct)
    {
        if (await current()) await slack.UpdateMessageAsync(target.Chat, message, text, null, ct, current);
    }

    public async Task<string?> ProblemAsync(string person, CancellationToken ct)
    {
        if (await users.GetAsync(person, ct) is not { } user) return "no-address";
        if (!user.SlackEnabled) return "off";
        if (await users.GetOwnAddressProblemAsync(user, SharedChatStore.EmailsManaged(configuration), ct) is { } problem) return problem;
        return await PersonAsync(user.Email!, false, false, ct) is { Id: null } missing
            ? missing.Failed ? "unavailable" : missing.Outside ? "outside" : "unknown" : null;
    }

    /// <summary>A button of a copy.</summary>
    public async Task HandleButtonAsync(SharedChatRelay relay, string action, string? channel, string? message, string? thread, string? sender,
        DecisionRequestService decisions, CancellationToken ct)
    {
        if (channel is null || message is null || sender is null) return;
        var notice = await relay.HandleAsync(this, new(channel, message, sender, action[SharedChatRelay.Action.Length..], null), decisions, ct);
        await slack.PostEphemeralAsync(channel, sender, Notice(notice ?? SharedChatRelay.Invalid), thread, ct);
    }

    /// <summary>A reply in the thread of a copy. False when the thread belongs to something else.</summary>
    public async Task<bool> HandleReplyAsync(SharedChatRelay relay, JsonElement ev, string thread, string text, bool files,
        DecisionRequestService decisions, CancellationToken ct)
    {
        string? Value(string name) => ev.TryGetProperty(name, out var value) ? value.GetString() : null;
        if (Value("channel") is not { } channel || Value("user") is not { } sender) return false;
        if (await relay.HandleAsync(this, new(channel, thread, sender, null, text, files), decisions, ct) is not { } notice) return false;
        await slack.PostEphemeralAsync(channel, sender, Notice(notice), thread, ct);
        return true;
    }

    private string Notice(string text) => $":information_source: {Encode(text)}";
}
