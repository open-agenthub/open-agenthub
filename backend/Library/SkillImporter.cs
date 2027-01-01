using AgentHub.Api.Persistence;

namespace AgentHub.Api.Library;

/// <summary>One skill as reported by an agent pod's local ~/.claude/skills scan.</summary>
public sealed record ImportedSkill(
    string Name, string? Description, string Content, IReadOnlyList<SkillFile>? Files,
    int? BaseVersion = null, string? BaseId = null);

public sealed record SkillBase(string Name, string Id, int Version, bool SessionCreated = false,
    int? EarlierVersion = null);

public sealed record ImportSkillsRequest(IReadOnlyList<ImportedSkill>? Skills);

public sealed record ImportSkillsResult(
    IReadOnlyList<string> Created,
    IReadOnlyList<string> Updated,
    IReadOnlyList<string> Unchanged,
    IReadOnlyList<string> Skipped)
{
    public List<SkillBase> Bases { get; } = [];
    public Dictionary<string, string> Conflicts { get; } = [];
}

/// <summary>
/// Imports skills an agent created locally in its session (unmanaged directories
/// under ~/.claude/skills) into the hub library — scoped to the session's project,
/// or personal when the session has none. Unchanged skills are skipped so repeated
/// syncs do not pile up identical versions.
/// </summary>
public sealed class SkillImporter
{
    private readonly ISkillStore _skills;
    private readonly SkillSearchService _search;
    private readonly ILogger<SkillImporter> _log;

    private readonly ILibraryAccess? _library;

    public SkillImporter(ISkillStore skills, SkillSearchService search, ILogger<SkillImporter> log,
        ILibraryAccess? library = null)
    {
        _library = library;
        _skills = skills;
        _search = search;
        _log = log;
    }

    public async Task<ImportSkillsResult> ImportAsync(
        SessionRecord session, IReadOnlyList<ImportedSkill> skills, CancellationToken ct)
    {
        List<string> created = [], updated = [], unchanged = [], skipped = [];
        var result = new ImportSkillsResult(created, updated, unchanged, skipped);
        var own = await _skills.ListByOwnerAsync(session.Owner, ct);

        IReadOnlyList<SkillRecord>? accessible = null;
        foreach (var skill in skills)
        {
            try
            {
                var name = LibraryValidation.ValidateSkillName(skill.Name);
                var files = LibraryValidation.ValidateSkillFiles(skill.Files) ?? [];
                var request = new SaveSkillRequest(
                    name,
                    LibraryValidation.ValidateDescription(skill.Description),
                    LibraryValidation.ValidateSkillContent(skill.Content),
                    ProjectId: session.ProjectId,
                    Comment: "Imported from the session's local skill directory.",
                    SavedBy: $"session:{session.Id}",
                    Files: files);

                var existing = own.FirstOrDefault(r =>
                    r.Name == name && r.ProjectId == session.ProjectId);
                // Zero is a restored or newly created folder with no provenance.
                // A visible personal or shared copy must not be shadowed by a new project skill.
                if (skill.BaseVersion == 0 && existing == null && _library != null)
                {
                    accessible ??= await _library.ListAccessibleSkillsAsync(session.Owner, session.ProjectId, ct);
                    var visible = accessible.Where(r => r.Name == name).OrderBy(r => r.Owner != session.Owner).FirstOrDefault();
                    if (visible != null)
                    {
                        var match = await MatchAsync(_skills, visible, request.Content, files, ct);
                        if (match == null) throw SkillConflict.Newer(visible);
                        result.Bases.Add(new(name, visible.Id, match.Value));
                        unchanged.Add(name);
                        continue;
                    }
                }
                if ((skill.BaseId != null && skill.BaseId != existing?.Id)
                    || (skill.BaseVersion is not (null or 0) && existing == null))
                    throw SkillConflict.Missing(name);

                var save = existing == null
                    ? new SessionSave(await _skills.CreateAsync(session.Owner, request, ct))
                    : await _skills.SaveFromSessionAsync(session.Owner, existing.Id, request,
                        skill.BaseVersion, import: true, ct);
                var record = save.Record;
                // A pull may have held the manifest lock until the first import
                // acknowledgement timed out. Recover the folder's original role.
                var sessionCreated = skill.BaseVersion == 0 && save.MatchedVersion == record.Version
                    && (await _skills.ListVersionsAsync(record.Id, ct)).Any(v =>
                        v.Version == record.Version && v.CreatedBy == request.SavedBy && v.Comment == request.Comment);
                // Matching an older revision does not mean the edit started there.
                // Moving the base backwards would block the very next edit.
                var historical = save.MatchedVersion != null && save.MatchedVersion != record.Version;
                var origin = historical && skill.BaseVersion > 0
                    ? skill.BaseVersion.Value : save.MatchedVersion ?? record.Version;
                result.Bases.Add(new(name, record.Id, origin, sessionCreated,
                    historical && skill.BaseVersion == record.Version ? save.MatchedVersion : null));
                if (save.MatchedVersion != null)
                {
                    unchanged.Add(name);
                    continue;
                }
                (existing is null ? created : updated).Add(name);
                await _search.IndexAsync(record, request.Content, ct);
            }
            catch (SkillConflict conflict)
            {
                result.Conflicts[skill.Name] = conflict.Message;
                skipped.Add(skill.Name);
            }
            catch (ArgumentException e)
            {
                _log.LogInformation("Skipping skill import '{Name}' from session {Id}: {Reason}",
                    skill.Name, session.Id, e.Message);
                skipped.Add(skill.Name);
            }
        }
        return result;
    }

    internal static async Task<int?> MatchAsync(ISkillStore store, SkillRecord record,
        string content, IReadOnlyList<SkillFile> files, CancellationToken ct)
    {
        var incoming = files.OrderBy(f => f.Path, StringComparer.Ordinal).ToArray();
        for (var v = record.Version; v > 0; v--)
        {
            if (await store.GetVersionContentAsync(record.Id, v, ct) != content) continue;
            var stored = await store.GetFilesAsync(record.Id, v, ct);
            if (stored.OrderBy(f => f.Path, StringComparer.Ordinal).SequenceEqual(incoming))
                return v;
        }
        return null;
    }
}
