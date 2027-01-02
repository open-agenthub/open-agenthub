using Microsoft.AspNetCore.Authentication;
using OpenIddict.Validation.AspNetCore;

namespace AgentHub.Api.Mcp;

/// <summary>Tells a request with a token of the hub's own MCP sign-in from one signed in by the identity provider.</summary>
public static class McpSignIn
{
    // The claims cannot tell: the MCP token copies the provider's claim names, with the username as "name".
    // The scheme that accepted the request can, and a client has no influence on it.
    public static bool Accepted(HttpContext context) =>
        context.Features.Get<IAuthenticateResultFeature>()?.AuthenticateResult?.Ticket?.AuthenticationScheme
            == OpenIddictValidationAspNetCoreDefaults.AuthenticationScheme;
}
