// -----------------------------------------------------------------------------
// Open AgentHub Enterprise Edition — session sharing.
// Part of the Enterprise Edition; NOT covered by the AGPL-3.0 license of the
// open-core. Source-available under the Open AgentHub Enterprise License
// (see ee/LICENSE); a valid subscription is required for production use.
// -----------------------------------------------------------------------------
using AgentHub.Api.Persistence;

namespace AgentHub.Api.Ee.Sharing;

/// <summary>
/// A person the share dialogs offer. The address itself is never returned. <c>FoundBy</c> is set when
/// somebody typed an address and the provider has not confirmed it for this account: <c>address</c>
/// when it does not say, <c>name</c> when only the name matched. A display name can look like an
/// address, and whoever types an address expects the person it belongs to.
/// </summary>
public sealed record ShareRecipientView(string Username, string? DisplayName, string? FoundBy)
{
    public static ShareRecipientView Of(AppUser person, string query)
    {
        // A username that is an address is what the provider identifies the person by.
        if (!query.Contains('@') || person.Owner == query) return new(person.Owner, person.DisplayName, null);
        var byAddress = person.EmailVerified != false && string.Equals(person.Email, query, StringComparison.OrdinalIgnoreCase);
        return new(person.Owner, person.DisplayName, !byAddress ? "name" : person.EmailVerified == true ? null : "address");
    }
}
