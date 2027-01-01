using AgentHub.Api.Ee.Sharing;
using AgentHub.Api.Persistence;

namespace AgentHub.Api.Library;

/// <summary>Who saved a version, as far as the reader may know it: <c>you</c>, <c>person</c> or <c>session</c>.
/// Name and SessionId are null for a session the reader cannot open, and for one that is gone.</summary>
public sealed record SkillSaver(string Kind, string? Name = null, string? SessionId = null);

/// <summary>One skill as a row of the page, with the save of its version.</summary>
/// <param name="Library">The library the skill lives in, a <see cref="SkillLibraryInfo.Key"/>.</param>
/// <param name="Comment">Why the newest version was saved; empty when nobody wrote it down.</param>
public sealed record SkillBrowseItem(
    string Id, string Name, string Description, string Owner, bool Mine, string? ProjectId,
    string Library, bool SharedWithEveryone, int Version, int FileCount,
    SkillSaver SavedBy, string Comment, DateTime CreatedAt, DateTime UpdatedAt);

/// <summary>One library and how much is in it.</summary>
/// <param name="Key"><c>personal</c>, <c>project:{id}</c>, <c>everyone</c> or <c>shared</c>.</param>
/// <param name="Name">The project's name; null for the others, and for a project that was deleted.</param>
/// <param name="Recent">How many of them are new or changed since <see cref="SkillBrowser.RecentDays"/> days.</param>
public sealed record SkillLibraryInfo(string Key, string? Name, int Count, int Recent);

public sealed record SkillLibraries(
    int Total, int Recent, IReadOnlyList<SkillLibraryInfo> Libraries, bool SearchByMeaning);

/// <summary>What a session can use and what it saved, of the skills the reader may read.</summary>
public sealed record SessionSkillCounts(string Id, string Title, int Usable, int Saved);

/// <summary>One page of skills, and how many there are in all.</summary>
/// <param name="NextOffset">Where the next page starts; null on the last one.</param>
public sealed record SkillPage(
    IReadOnlyList<SkillBrowseItem> Items, int Total, int? NextOffset, SessionSkillCounts? Session = null);

/// <summary>What to show: every field narrows it further.</summary>
/// <param name="Library">One library, or null for all of them.</param>
/// <param name="Session">Only the skills this session can use, or with <paramref name="Saved"/> those it saved.</param>
public sealed record SkillBrowseQuery(
    string? Library = null, string? Text = null, string? Session = null, bool Saved = false,
    string Sort = "recent", int Offset = 0, int Limit = SkillBrowser.DefaultLimit);

/// <summary>
/// The libraries as a person looks around in them (docs/skill-browser.md). Reads only, and only what
/// <see cref="ILibraryAccess"/> gives this person.
/// </summary>
public sealed class SkillBrowser(
    ILibraryAccess access, ISkillStore skills, SkillSearchService search, IProjectStore projects,
    ISessionAccessService sessions, ISessionStore sessionStore)
{
    public const int DefaultLimit = 50;
    public const int MaxLimit = 100;
    public const int RecentDays = 7;

    public const string Personal = "personal";
    public const string Everyone = "everyone";
    public const string Shared = "shared";
    private const string ProjectPrefix = "project:";
    private const string SessionPrefix = "session:";

    public async Task<SkillLibraries> LibrariesAsync(string reader, CancellationToken ct = default)
    {
        var (records, everyone) = await ReadableAsync(reader, ct);
        var own = await projects.ListAsync(reader, ct);
        var since = DateTime.UtcNow.AddDays(-RecentDays);
        SkillLibraryInfo Info(string key, string? name)
        {
            var inside = records.Where(r => IsIn(r, key, reader, everyone)).ToList();
            return new(key, name, inside.Count, inside.Count(r => r.UpdatedAt >= since));
        }

        var libraries = own.OrderBy(p => p.SortOrder).Select(p => Info(ProjectPrefix + p.Id, p.Name)).ToList();
        // Deleting a project leaves its skills where they were. Without an entry here nobody would find them again.
        libraries.AddRange(records.Where(r => r.Owner == reader && r.ProjectId is not null)
            .Select(r => r.ProjectId!).Distinct().Except(own.Select(p => p.Id))
            .Order(StringComparer.Ordinal).Select(id => Info(ProjectPrefix + id, null)));
        libraries.Add(Info(Personal, null));
        libraries.AddRange(new[] { Info(Everyone, null), Info(Shared, null) }.Where(l => l.Count > 0));
        return new(records.Count, records.Count(r => r.UpdatedAt >= since), libraries, search.ByMeaning);
    }

    /// <summary>Null when the query names a session the reader cannot open.</summary>
    public async Task<SkillPage?> BrowseAsync(string reader, SkillBrowseQuery query, CancellationToken ct = default)
    {
        if (query.Offset < 0 || query.Limit is < 1 or > MaxLimit)
            throw new ArgumentException($"The limit must be 1 to {MaxLimit}, and the offset must not be negative.");
        if (query.Sort is not ("recent" or "name"))
            throw new ArgumentException("Sort must be 'recent' or 'name'.");

        var (records, everyone) = await ReadableAsync(reader, ct);
        SessionSkillCounts? counts = null;
        IEnumerable<SkillRecord> chosen = records;
        if (!string.IsNullOrWhiteSpace(query.Session))
        {
            if (await sessions.ResolveUserAsync(reader, query.Session, ct) is not { } opened) return null;
            // The access check returns a session without its project, and without that the project's skills are missing.
            if (await sessionStore.GetByIdAsync(opened.Session.Id, ct) is not { } session) return null;
            var usable = (await access.ListSessionSkillsAsync(session.Owner, session.ProjectId, ct))
                .Select(r => r.Id).ToHashSet(StringComparer.Ordinal);
            var saved = (await skills.ListSavesAsync(SessionPrefix + session.Id, ct)).ToLookup(s => s.SkillId, s => s.Version);
            // Of somebody else's skill only the version on the page counts.
            bool SavedHere(SkillRecord r) => r.Owner == reader ? saved[r.Id].Any() : saved[r.Id].Contains(r.Version);
            counts = new(session.Id, session.Title, records.Count(r => usable.Contains(r.Id)), records.Count(SavedHere));
            chosen = query.Saved ? records.Where(SavedHere) : records.Where(r => usable.Contains(r.Id));
        }
        if (!string.IsNullOrWhiteSpace(query.Library))
            chosen = chosen.Where(r => IsIn(r, query.Library, reader, everyone));

        List<SkillRecord> ordered;
        if (!string.IsNullOrWhiteSpace(query.Text))
        {
            // Ranked by the search, which returns its best hits and not an endless list.
            var byId = chosen.ToDictionary(r => r.Id);
            ordered = (await search.SearchAsync(reader, byId.Values.ToList(), query.Text, SkillSearchService.MaxLimit, ct))
                .Select(hit => byId[hit.Id]).ToList();
        }
        else
        {
            // The id last: two skills saved in the same moment must not change places between two pages.
            ordered = (query.Sort == "name"
                ? chosen.OrderBy(r => r.Name, StringComparer.Ordinal)
                : chosen.OrderByDescending(r => r.UpdatedAt)).ThenBy(r => r.Id, StringComparer.Ordinal).ToList();
        }

        var page = ordered.Skip(query.Offset).Take(query.Limit).ToList();
        var saves = (await skills.ListSaveInfosAsync(page.Select(r => new SkillSave(r.Id, r.Version)).ToList(), ct)).ToDictionary(s => s.SkillId);
        var savers = await SaversAsync(reader, page.Select(r => (r.Owner, saves.GetValueOrDefault(r.Id)?.SavedBy ?? r.Owner)), ct);
        var items = page.Select(r =>
        {
            var save = saves.GetValueOrDefault(r.Id);
            return new SkillBrowseItem(r.Id, r.Name, r.Description, r.Owner, r.Owner == reader, r.ProjectId,
                LibraryOf(r, reader, everyone), everyone.Contains(r.Id), r.Version, save?.FileCount ?? 0,
                savers[(r.Owner, save?.SavedBy ?? r.Owner)], save?.Comment ?? "", r.CreatedAt, r.UpdatedAt);
        }).ToList();
        var next = query.Offset + page.Count;
        return new(items, ordered.Count, next < ordered.Count ? next : null, counts);
    }

    /// <summary>What the reader may know about who saved something, by owner of the skill and stored saver.</summary>
    public async Task<IReadOnlyDictionary<(string Owner, string SavedBy), SkillSaver>> SaversAsync(
        string reader, IEnumerable<(string Owner, string SavedBy)> saves, CancellationToken ct = default)
    {
        var result = new Dictionary<(string, string), SkillSaver>();
        foreach (var save in saves.Distinct())
            result[save] = await SaverAsync(reader, save.Owner, save.SavedBy, ct);
        return result;
    }

    private async Task<SkillSaver> SaverAsync(string reader, string owner, string savedBy, CancellationToken ct)
    {
        if (savedBy == reader) return new("you");
        if (savedBy.StartsWith(SessionPrefix, StringComparison.Ordinal))
            return await sessions.ResolveUserAsync(reader, savedBy[SessionPrefix.Length..], ct) is { } opened
                ? new("session", opened.Session.Title, opened.Session.Id)
                : new("session");
        // The owner of a shared skill is named in the share already. Anybody else is not the reader's business.
        return new("person", savedBy == owner ? owner : null);
    }

    private async Task<(IReadOnlyList<SkillRecord> Records, IReadOnlySet<string> Everyone)> ReadableAsync(
        string reader, CancellationToken ct) =>
        (await access.ListSkillsAsync(reader, ct),
            (await access.ListSkillIdsSharedWithEveryoneAsync(ct)).ToHashSet(StringComparer.Ordinal));

    private static string LibraryOf(SkillRecord record, string reader, IReadOnlySet<string> everyone) =>
        record.Owner != reader ? everyone.Contains(record.Id) ? Everyone : Shared
        : record.ProjectId is null ? Personal : ProjectPrefix + record.ProjectId;

    // A skill of one's own that is shared with everyone is in both: else the organisation's library looks
    // empty to the person who filled it.
    private static bool IsIn(SkillRecord record, string library, string reader, IReadOnlySet<string> everyone) =>
        library == LibraryOf(record, reader, everyone) || library == Everyone && everyone.Contains(record.Id);
}
