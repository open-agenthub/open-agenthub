using System.Security.Cryptography;
using System.Text.Json;
using AgentHub.Api.Models;

namespace AgentHub.Api.Persistence;

/// <summary>
/// One request to create a session, named by the page that sent it (docs/session-creation.md). Stored in the
/// transaction that adds the session's row, so there is a session for it or no trace of it, and never two.
/// </summary>
/// <param name="Key">Chosen by the sender, a UUID. Only meaningful together with the owner.</param>
/// <param name="Content">Hash of what was asked for, to tell a repetition from another task with the same key.</param>
public sealed record SessionCreation(Guid Key, string Content)
{
    public const string Ddl = """
        CREATE TABLE IF NOT EXISTS session_creations (
            owner      TEXT NOT NULL,
            key        UUID NOT NULL,
            content    TEXT NOT NULL,
            session_id TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            PRIMARY KEY (owner, key)
        );
        """;

    public static SessionCreation For(Guid key, CreateSessionRequest request) =>
        new(key, Convert.ToHexString(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(request))));
}

/// <summary>Another request with this key was stored first.</summary>
public sealed class SessionCreationTakenException() : Exception("The session was already created by the same request.");

/// <summary>What the sender has to know about its key: the content changed, the session is gone or was taken back, or
/// (503) nothing is certain yet and the key stays good.</summary>
public sealed class SessionCreationRefusedException(int status, string code, string message) : Exception(message)
{
    public int Status { get; } = status;
    public string Code { get; } = code;
}
