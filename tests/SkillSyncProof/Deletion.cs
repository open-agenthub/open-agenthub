using AgentHub.Api.Library;
using AgentHub.Api.Storage;
using Npgsql;

internal static class Deletion
{
    // Keep the save open until PostgreSQL confirms the delete is waiting for it.
    // A timed sleep alone can let the delete start after the commit and hide the race.
    public static async Task RunAsync(IServiceProvider services, string connectionString)
    {
        var skills = services.GetRequiredService<ISkillStore>();
        var objects = services.GetRequiredService<IArtifactStore>();
        var first = await skills.CreateAsync("owner", new SaveSkillRequest(
            "delete-" + Guid.NewGuid().ToString("N"), null, "# one"));
        var prefix = first.Id + "/" + Guid.NewGuid().ToString("N");
        var body = IArtifactStore.SkillVersionKey(prefix, 2);
        var helper = IArtifactStore.SkillFileKey(prefix, 2, "helper");
        if (!await objects.TryPutTextAsync(body, "# two") || !await objects.TryPutTextAsync(helper, "run"))
            throw new InvalidOperationException("Use a disposable local bucket for this proof.");

        await objects.TryPutTextAsync(IArtifactStore.SkillVersionKey(first.Id, 2), "# two");
        await objects.TryPutTextAsync(IArtifactStore.SkillFileKey(first.Id, 2, "helper"), "run");
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync();
        await using var tx = await connection.BeginTransactionAsync();
        await using var save = new NpgsqlCommand("""
            UPDATE skills SET version = 2 WHERE id = @id;
            INSERT INTO skill_versions (skill_id, version, name, content_in_s3, artifact_id)
            SELECT id, 2, name, true, @prefix FROM skills WHERE id = @id;
            INSERT INTO skill_files (skill_id, version, path, content_in_s3) VALUES (@id, 2, 'helper', true)
            """, connection, tx);
        save.Parameters.AddWithValue("id", first.Id);
        save.Parameters.AddWithValue("prefix", prefix);
        await save.ExecuteNonQueryAsync();

        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var deletion = skills.DeleteAsync("owner", first.Id, timeout.Token);
        await using var waiting = new NpgsqlCommand("""
            SELECT EXISTS (SELECT FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid)))
            """, connection, tx);
        while (!Equals(await waiting.ExecuteScalarAsync(timeout.Token), true))
            await Task.Delay(20, timeout.Token);
        await tx.CommitAsync();
        await deletion;

        await using var count = new NpgsqlCommand("""
            SELECT (SELECT count(*) FROM skills WHERE id = @id)
                 + (SELECT count(*) FROM skill_versions WHERE skill_id = @id)
                 + (SELECT count(*) FROM skill_files WHERE skill_id = @id)
            """, connection);
        count.Parameters.AddWithValue("id", first.Id);
        var remaining = (long)(await count.ExecuteScalarAsync())!;
        var keys = new[] { body, helper, IArtifactStore.SkillVersionKey(first.Id, 2),
            IArtifactStore.SkillFileKey(first.Id, 2, "helper"), IArtifactStore.SkillKey(first.Id), IArtifactStore.SkillVersionKey(first.Id, 1) };
        var leftover = 0;
        foreach (var key in keys)
            if (await objects.GetTextAsync(key) != null) leftover++;
        Console.WriteLine($"After delete: {remaining} rows, {leftover} objects");
        if (remaining + leftover != 0) Environment.ExitCode = 1;
    }
}
