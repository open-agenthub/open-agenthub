using System.Text.Json.Serialization;
namespace AgentHub.Api.Models;

/// <summary>How a stored secret reaches a session (docs/session-secrets.md).</summary>
public static class SessionSecretDelivery
{
    /// <summary>An environment variable of the agent container, read when the container starts.</summary>
    public const string Env = "env";
    /// <summary>A file in <c>$HOME/.secrets</c>, kept current while the session runs.</summary>
    public const string File = "file";
    /// <summary>Typed into the session's browser by the hub, on the sites its owner allows. The session gets the
    /// name only: the value never reaches the agent's container (docs/design/browser-secrets.md).</summary>
    public const string Browser = "browser";

    public static bool IsValid(string? value) => value is Env or File or Browser;
}

/// <summary>
/// What a listing shows of a stored secret: everything except the value, which is written and
/// never read back to any client.
/// </summary>
public sealed record SessionSecretInfo(string Id, string Name, string Delivery, string? Description, DateTime UpdatedAt,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<string>? Sites = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)] bool AnyField = false,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Notice = null);

/// <summary>
/// Stores a new secret, or, with <see cref="Id"/>, changes the stored one with that id: name,
/// delivery, description, and the value when <see cref="Value"/> is not null. A null value on an
/// update keeps the stored one, so the rest can be edited without the owner typing the secret
/// again. The id identifies a secret, not the name: two may share a name (#253).
/// <see cref="Sites"/> and <see cref="AnyField"/> count for the browser delivery only, and null keeps them too.
/// </summary>
public sealed record UpsertSessionSecretRequest(string? Name, string? Delivery, string? Value, string? Description,
    string? Id = null, IReadOnlyList<string>? Sites = null, bool? AnyField = null)
{
    /// <summary>The id a new secret gets, chosen by the hub before it writes, so that an answer
    /// that stops half-way can be found and removed (#827). Never read from a request body.</summary>
    [System.Text.Json.Serialization.JsonIgnore]
    public string? NewId { get; init; }

    // Only the hub knows who answered. Keep this decision out of the request body.
    [System.Text.Json.Serialization.JsonIgnore]
    public bool EnteredByCollaborator { get; init; }
}

/// <summary>
/// What answering a secret request gave the session: the secret, under the name the session sees
/// it, and whether a restart is needed for it to arrive — a variable only reaches a container
/// that starts after it was granted.
/// </summary>
public sealed record SessionSecretGrant(string SecretId, string Name, string Delivery, bool RestartRequired);

/// <summary>An agent asks for a secret: a name, how it wants it, what it is for. Never a value.
/// <see cref="Site"/> is the website it wants to sign in to, for the browser delivery only.</summary>
public sealed record SecretRequestBody(string? Name, string? Delivery, string? Purpose, string? Site = null);

/// <summary>
/// The owner answers a request: with a stored secret by <see cref="SecretId"/>, or with
/// <see cref="Secret"/>, which is stored in the same call so that a refused grant leaves nothing
/// stored (#330). From a collaborator only the value in <see cref="Secret"/> counts (#827).
/// </summary>
public sealed record ProvideSecretRequestBody(string? SecretId, UpsertSessionSecretRequest? Secret = null);

/// <summary>An owner grant is private to this session unless inheritance is explicitly enabled.</summary>
public sealed record SessionSecretAccess(string SecretId, bool InheritToChildren = false);

/// <summary>Persisted provenance is assigned by the service, never trusted from a request.</summary>
public sealed record StoredSessionSecretGrant(string SecretId, bool InheritToChildren, string Source, string? SourceSessionId = null)
{
    /// <summary>The answers to secret requests this "requested" grant exists for, separated by spaces. Each takes
    /// back its own entry only; without entries left the grant goes. Null for any other grant, and for one from
    /// before this was recorded. Internal: not part of what the API returns.</summary>
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Answers { get; init; }
    /// <summary>One of <see cref="Answers"/> added the secret to the session's ceiling.</summary>
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    public bool WidenedCeiling { get; init; }
}

public sealed record SessionSecretProvenance(string Id, string Name, string Delivery, string Provenance, bool InheritToChildren,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Notice = null);

/// <summary>A secret on its way to the browser pod. Never part of an answer, and its text form names no value.</summary>
public sealed record BrowserSecret(string Id, string Name, IReadOnlyList<string> Sites, bool AnyField, byte[] Value)
{
    public override string ToString() => $"BrowserSecret {Id}";
}
