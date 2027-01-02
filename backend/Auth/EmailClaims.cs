using System.Security.Claims;

namespace AgentHub.Api.Auth;

/// <summary>The address in a sign-in token, and whether the provider vouches for it.</summary>
public static class EmailClaims
{
    /// <summary>
    /// Verified is null when the provider says nothing. Providers send the claim as a JSON boolean or
    /// as a string, in either case of letters; anything else counts as no statement.
    /// </summary>
    public static (string? Email, bool? Verified) Read(ClaimsPrincipal user) => (
        user.FindFirstValue(ClaimTypes.Email) ?? user.FindFirstValue("email"),
        bool.TryParse(user.FindFirstValue("email_verified"), out var verified) ? verified : null);
}
