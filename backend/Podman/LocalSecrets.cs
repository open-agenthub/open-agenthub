using System.Net;
using k8s;
using k8s.Autorest;
using k8s.Models;
using Microsoft.AspNetCore.DataProtection;
using Npgsql;

namespace AgentHub.Api.Services;

public sealed class LocalSecrets(IConfiguration configuration, IDataProtectionProvider protection) : IHostedService
{
    private readonly NpgsqlDataSource db = Persistence.PostgresDataSources.Shared(configuration);
    public async Task StartAsync(CancellationToken ct)
    {
        await using var cmd = db.CreateCommand("""
            CREATE TABLE IF NOT EXISTS podman_secrets (
                name text PRIMARY KEY, version uuid NOT NULL, ciphertext text NOT NULL
            )
            """);
        await cmd.ExecuteNonQueryAsync(ct);
    }
    public Task StopAsync(CancellationToken ct) => Task.CompletedTask;

    internal static HttpOperationException Error(HttpStatusCode code)
    {
        using var response = new HttpResponseMessage(code);
        return new HttpOperationException(code.ToString())
        {
            Response = new HttpResponseMessageWrapper(response, code.ToString())
        };
    }

    internal static bool Matches(V1ObjectMeta meta, string? selector) => string.IsNullOrEmpty(selector) || selector.Split(',').All(term =>
    {
        var pair = term.Split('=', 2);
        return meta.Labels?.TryGetValue(pair[0], out var value) == true && (pair.Length == 1 || pair[1] == value);
    });
    private IDataProtector For(string name) => protection.CreateProtector("agenthub.local-secrets.v1", name);
    public async Task<V1SecretList> ListAsync(string? selector, CancellationToken ct, string? name = null)
    {
        await using var cmd = db.CreateCommand("SELECT name, version, ciphertext FROM podman_secrets" + (name is null ? "" : " WHERE name=$1"));
        if (name is not null) cmd.Parameters.AddWithValue(name);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        var result = new V1SecretList { Items = [] };
        while (await reader.ReadAsync(ct))
        {
            var secret = KubernetesJson.Deserialize<V1Secret>(For(reader.GetString(0)).Unprotect(reader.GetString(2)));
            secret.Metadata.ResourceVersion = reader.GetGuid(1).ToString();
            if (Matches(secret.Metadata, selector)) result.Items.Add(secret);
        }
        return result;
    }
    public async Task<V1Secret> ReadAsync(string name, CancellationToken ct) =>
        (await ListAsync(null, ct, name)).Items.SingleOrDefault() ?? throw Error(HttpStatusCode.NotFound);
    public async Task<V1Secret> WriteAsync(V1Secret body, bool create, CancellationToken ct)
    {
        var name = body.Metadata.Name;
        var version = Guid.NewGuid();
        await using var cmd = db.CreateCommand(create
            ? "INSERT INTO podman_secrets(name,version,ciphertext) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING"
            : "UPDATE podman_secrets SET version=$2,ciphertext=$3 WHERE name=$1 AND ($4::uuid IS NULL OR version=$4)");
        cmd.Parameters.AddWithValue(name);
        cmd.Parameters.AddWithValue(version);
        cmd.Parameters.AddWithValue(For(name).Protect(KubernetesJson.Serialize(body)));
        if (!create) cmd.Parameters.AddWithValue(body.Metadata.ResourceVersion is { } v ? Guid.Parse(v) : DBNull.Value);
        if (await cmd.ExecuteNonQueryAsync(ct) == 0) throw Error(HttpStatusCode.Conflict);
        body.Metadata.ResourceVersion = version.ToString();
        return body;
    }
    public async Task DeleteAsync(string name, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand("DELETE FROM podman_secrets WHERE name=$1");
        cmd.Parameters.AddWithValue(name);
        if (await cmd.ExecuteNonQueryAsync(ct) == 0) throw Error(HttpStatusCode.NotFound);
    }
}
