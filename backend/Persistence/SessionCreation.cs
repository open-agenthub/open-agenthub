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
/// <param name="Sources">API sources came with it. They are stored after the session, so a hub can end in between.</param>
public sealed record SessionCreation(Guid Key, string Content, bool Sources = false)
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
        -- A row from before this column, or from a hub that does not know it, counts as confirmed: its session is never taken back.
        ALTER TABLE session_creations ADD COLUMN IF NOT EXISTS state TEXT NOT NULL DEFAULT 'confirmed';
        -- On the session: a key is forgotten after a week, and a routine can lose its schedule much later.
        ALTER TABLE sessions ADD COLUMN IF NOT EXISTS api_sources_pending BOOLEAN;
        ALTER TABLE sessions ADD COLUMN IF NOT EXISTS start_files jsonb;
        """;

    public static SessionCreation For(Guid key, CreateSessionRequest request) =>
        new(key, Convert.ToHexString(SHA256.HashData(request.InitialFiles is null
            ? JsonSerializer.SerializeToUtf8Bytes(request)
            : JsonSerializer.SerializeToUtf8Bytes(new CreateWithFiles(request, request.InitialFiles)))), request.EphemeralApiSources.Count > 0);
}

public sealed record StoredCreation(string Content, string SessionId, string State)
{
    /// <summary>Nobody has seen yet whether the start worked.</summary>
    public const string Open = "open";
    /// <summary>It worked, once. Whatever is missing later was removed later: it is no reason to start anything again, and
    /// none to take the session back. Final.</summary>
    public const string Confirmed = "confirmed";
    /// <summary>The session is being taken back. Final as well: of two hubs, one confirms or the other one withdraws.</summary>
    public const string Withdrawn = "withdrawn";
}

/// <summary>The key was settled or given to a newer session meanwhile. What it says now is the answer.</summary>
public sealed class SessionCreationMovedException() : Exception("The start was settled by another request.");

/// <summary>Another request with this key was stored first.</summary>
public sealed class SessionCreationTakenException() : Exception("The session was already created by the same request.");

/// <summary>What the sender has to know about its key: the content changed, the session is gone or was taken back, or
/// (503) nothing is certain yet and the key stays good.</summary>
public sealed class SessionCreationRefusedException(int status, string code, string message) : Exception(message)
{
    public int Status { get; } = status;
    public string Code { get; } = code;
}
