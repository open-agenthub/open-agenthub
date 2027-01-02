// -----------------------------------------------------------------------------
// Open AgentHub Enterprise Edition — Session sharing.
// Part of the Enterprise Edition; NOT covered by the AGPL-3.0 license of the
// open-core. Source-available under the Open AgentHub Enterprise License
// (see ee/LICENSE); a valid subscription is required for production use.
// -----------------------------------------------------------------------------
using AgentHub.Api.Licensing;

namespace AgentHub.Api.Ee.Sharing;

/// <summary>Thrown by every sharing operation on an instance without an active enterprise
/// licence. HTTP surfaces answer 402, MCP tools <c>license_required</c>.</summary>
public sealed class LicenseRequiredException()
    : InvalidOperationException("An active enterprise license is required.");

/// <summary>
/// The recipient of a direct share has never signed in to this instance. A subclass of
/// <see cref="ArgumentException"/> so the existing "bad request" handling keeps working, and a
/// type of its own so a client can branch on it (<c>unknown_recipient</c>) without matching the
/// message text — rewording the sentence must not change the error code.
/// </summary>
public sealed class UnknownRecipientException(string recipient)
    : ArgumentException("Recipient is not a known user.", nameof(recipient))
{
    public string Recipient { get; } = recipient;
}

/// <summary>The owner-facing half of <see cref="SessionShareStore"/>, so the service can be
/// tested without Postgres. Access resolution stays on <see cref="ISessionAccessStore"/>.</summary>
public interface ISessionShareStore
{
    Task<SessionSharingOverview> ListForOwnerAsync(string owner, string sessionId, CancellationToken ct = default);
    Task<IReadOnlyList<StoredSessionAccess>> ListSharedWithAsync(string recipient, CancellationToken ct = default);
    Task<DirectSessionShare> UpsertDirectAsync(string owner, string sessionId, string recipient, ShareRole role, CancellationToken ct = default);
    Task DeleteDirectAsync(string owner, string sessionId, string recipient, CancellationToken ct = default);
    /// <summary>Adds a group share or changes its role.</summary>
    /// <param name="requireMembership">False only once the caller has checked the group against
    /// <see cref="Identity.GroupShareVisibility"/>; the store then still requires it to exist.</param>
    Task<GroupSessionShare> UpsertGroupAsync(string owner, string sessionId, string group, ShareRole role, CancellationToken ct = default, bool requireMembership = true);
    Task DeleteGroupAsync(string owner, string sessionId, string group, CancellationToken ct = default);
    Task<IssuedSessionShareLink> CreateLinkAsync(string owner, string sessionId, ShareRole role, DateTime? expiresAt, CancellationToken ct = default);
    Task<SessionShareLink> UpdateLinkAsync(string owner, string sessionId, string linkId, ShareRole role, DateTime? expiresAt, CancellationToken ct = default);
    Task DeleteLinkAsync(string owner, string sessionId, string linkId, CancellationToken ct = default);
    Task<SessionMcpPolicy?> SetMcpPolicyAsync(string owner, string sessionId, IReadOnlyCollection<string>? blockedServers, IReadOnlyCollection<string>? blockedTools, CancellationToken ct = default);
}

/// <summary>
/// Everything an owner can do to a session's sharing, behind one licence check. The web
/// controller, the token API and the MCP tools all go through here; see
/// <c>docs/session-sharing-api.md</c> for why none of them talks to the store directly.
///
/// Errors: <see cref="LicenseRequiredException"/> (no licence), <see cref="KeyNotFoundException"/>
/// (the session is not the caller's, or the grant/link does not exist — one answer for both, so a
/// caller cannot probe other owners' session ids), <see cref="UnknownRecipientException"/> and
/// other <see cref="ArgumentException"/>s for invalid input.
/// </summary>
public interface ISessionSharingService
{
    Task<SessionSharingOverview> ListAsync(string owner, string sessionId, CancellationToken ct = default);
    Task<IReadOnlyList<SharedSessionInfo>> ListSharedWithAsync(string recipient, CancellationToken ct = default);
    Task<DirectSessionShare> ShareWithUserAsync(string owner, string sessionId, string recipient, ShareRole role, CancellationToken ct = default);
    Task UnshareUserAsync(string owner, string sessionId, string recipient, CancellationToken ct = default);
    /// <summary>Shares with every member of a group the owner belongs to (#630).</summary>
    Task<GroupSessionShare> ShareWithGroupAsync(string owner, string sessionId, string group, ShareRole role, CancellationToken ct = default);
    Task UnshareGroupAsync(string owner, string sessionId, string group, CancellationToken ct = default);
    /// <summary>Mints a link. The response carries the only copy of the token, as a URL a person
    /// can open — absolute when <c>FrontendOrigin</c> is configured, the path otherwise.</summary>
    Task<CreatedShareLinkResponse> CreateLinkAsync(string owner, string sessionId, ShareRole role, DateTime? expiresAt, CancellationToken ct = default);
    Task<SessionShareLink> UpdateLinkAsync(string owner, string sessionId, string linkId, ShareRole role, DateTime? expiresAt, CancellationToken ct = default);
    Task DeleteLinkAsync(string owner, string sessionId, string linkId, CancellationToken ct = default);
    Task<SessionMcpPolicy?> SetMcpPolicyAsync(string owner, string sessionId, IReadOnlyCollection<string>? blockedServers, IReadOnlyCollection<string>? blockedTools, CancellationToken ct = default);
}

public static class ShareLinkUrl
{
    /// <summary>
    /// Where a share link opens. Built from <c>FrontendOrigin</c> for the same reason as
    /// <see cref="Services.SessionUrl"/>: the URL is handed to a person, and a forwarded Host
    /// header must not decide where they end up. Unlike <c>SessionInfo.Url</c> this never yields
    /// null — the token is shown exactly once, and a null here would throw it away — so without
    /// an origin the path alone is returned, which still resolves inside the web app.
    /// </summary>
    public static string For(string? frontendOrigin, string token)
    {
        var path = "/shared/" + Uri.EscapeDataString(token);
        var origin = frontendOrigin?.Trim().TrimEnd('/');
        return string.IsNullOrEmpty(origin) ? path : origin + path;
    }
}

public sealed class SessionSharingService(
    ISessionShareStore store,
    IEnterpriseLicense license,
    string? frontendOrigin,
    Identity.GroupShareVisibility? groupVisibility = null) : ISessionSharingService
{
    public Task<SessionSharingOverview> ListAsync(string owner, string sessionId, CancellationToken ct = default)
    {
        RequireLicense();
        return store.ListForOwnerAsync(owner, sessionId, ct);
    }

    public async Task<IReadOnlyList<SharedSessionInfo>> ListSharedWithAsync(string recipient, CancellationToken ct = default)
    {
        RequireLicense();
        var stored = await store.ListSharedWithAsync(recipient, ct);
        var resolved = new List<SharedSessionInfo>(stored.Count);
        foreach (var access in stored)
        {
            // The query already excludes the recipient's own sessions, so this is the recipient
            // half of exactly the decision SessionAccessService makes for a single session.
            if (SessionAccessRules.ForRecipient(access.Session, access.Grants) is { } result)
                resolved.Add(SharedSessionSanitizer.Sanitize(result).WithDeadline(access.Session) with
                {
                    SendMessages = SessionAccessRules.CanWriteTerminal(result.Level) ? access.Messages != SharedMessages.None : null,
                    Messages = SessionAccessRules.CanWriteTerminal(result.Level) ? access.Messages : null,
                    ProjectMessages = access.ProjectMessages && SessionAccessRules.CanWriteTerminal(result.Level),
                    ProjectId = access.ProjectId,
                    ProjectName = access.ProjectName,
                    AuthMode = access.Session.AuthMode,
                    ReportedModel = access.Session.ReportedModel,
                    ParentSessionId = access.Session.ParentSessionId
                });
        }

        var visible = resolved.Select(session => session.Id).ToHashSet(StringComparer.Ordinal);
        return resolved
            .Select(session => session with
            {
                // A child that is shared on its own can still be nested under a parent that is
                // shared too; one whose parent the recipient cannot open shows no parent id.
                ParentSessionId = session.ParentSessionId is { } parent && visible.Contains(parent)
                    ? parent
                    : null
            })
            .ToArray();
    }

    public Task<DirectSessionShare> ShareWithUserAsync(string owner, string sessionId, string recipient, ShareRole role, CancellationToken ct = default)
    {
        RequireLicense();
        return store.UpsertDirectAsync(owner, sessionId, recipient, role, ct);
    }

    public Task UnshareUserAsync(string owner, string sessionId, string recipient, CancellationToken ct = default)
    {
        RequireLicense();
        return store.DeleteDirectAsync(owner, sessionId, recipient, ct);
    }

    public Task<GroupSessionShare> ShareWithGroupAsync(string owner, string sessionId, string group, ShareRole role, CancellationToken ct = default)
    {
        RequireLicense();
        // Without a visibility policy (hosts that wire only the store) the store keeps the
        // narrowest rule: the owner's own groups.
        if (groupVisibility is null) return store.UpsertGroupAsync(owner, sessionId, group, role, ct);
        return ShareWithVisibleGroupAsync(owner, sessionId, group?.Trim() ?? "", role, groupVisibility, ct);
    }

    private async Task<GroupSessionShare> ShareWithVisibleGroupAsync(string owner, string sessionId, string group,
        ShareRole role, Identity.GroupShareVisibility visibility, CancellationToken ct)
    {
        // Ownership first, so somebody else's session id answers 404 before anything about the
        // group is revealed.
        await store.ListForOwnerAsync(owner, sessionId, ct);
        if (group.Length == 0) throw new ArgumentException("Group is required.", nameof(group));
        if (!await visibility.MayShareWithAsync(owner, group, ct))
            throw new ArgumentException(visibility.Scope == Identity.GroupShareScope.Member
                ? "You can share only with a group you belong to."
                : "No such group.");
        return await store.UpsertGroupAsync(owner, sessionId, group, role, ct, requireMembership: false);
    }

    public Task UnshareGroupAsync(string owner, string sessionId, string group, CancellationToken ct = default)
    {
        RequireLicense();
        return store.DeleteGroupAsync(owner, sessionId, group, ct);
    }

    public async Task<CreatedShareLinkResponse> CreateLinkAsync(string owner, string sessionId, ShareRole role, DateTime? expiresAt, CancellationToken ct = default)
    {
        RequireLicense();
        var issued = await store.CreateLinkAsync(owner, sessionId, role, expiresAt, ct);
        return new CreatedShareLinkResponse(issued.Link, ShareLinkUrl.For(frontendOrigin, issued.Token));
    }

    public Task<SessionShareLink> UpdateLinkAsync(string owner, string sessionId, string linkId, ShareRole role, DateTime? expiresAt, CancellationToken ct = default)
    {
        RequireLicense();
        return store.UpdateLinkAsync(owner, sessionId, linkId, role, expiresAt, ct);
    }

    public Task DeleteLinkAsync(string owner, string sessionId, string linkId, CancellationToken ct = default)
    {
        RequireLicense();
        return store.DeleteLinkAsync(owner, sessionId, linkId, ct);
    }

    public Task<SessionMcpPolicy?> SetMcpPolicyAsync(string owner, string sessionId, IReadOnlyCollection<string>? blockedServers, IReadOnlyCollection<string>? blockedTools, CancellationToken ct = default)
    {
        RequireLicense();
        return store.SetMcpPolicyAsync(owner, sessionId, blockedServers, blockedTools, ct);
    }

    /// <summary>Checked before the store is touched, so a Community instance never opens a
    /// connection for a call it is going to refuse.</summary>
    private void RequireLicense()
    {
        if (!license.Enabled) throw new LicenseRequiredException();
    }
}
