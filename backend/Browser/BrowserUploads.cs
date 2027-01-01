using System.Net;
using System.Security.Cryptography;
using AgentHub.Api.Files;
using AgentHub.Api.Notifications;
using AgentHub.Api.Persistence;
using AgentHub.Api.Services;
using AgentHub.Api.Storage;

namespace AgentHub.Api.Browser;

public sealed record UploadSource(string? FileId, string? Name, long Size, string? Sha256);
public sealed record UploadRequest(string Id, string ClientId, string Ref, UploadSource[] Files, bool RunOutput = false);
public sealed record UploadReply(string? Ticket, string? Site, string? Label, string? Error, bool Uploaded);

/// <summary>Bind the owner's choice to one field and the bytes of every file in order.</summary>
public sealed class BrowserUploads(BrowserUploadStore store, IBrowserRuntimeClient runtime, ISessionFileService files,
    ISessionService sessions, SessionFileOptions options, IArtifactStore artifacts, IEnumerable<INotifier> notifiers,
    IBrowserSessionLock locks, IConfiguration configuration)
{
    public const long Limit = 50L * 1024 * 1024;

    private static SessionFileActor Actor(SessionRecord session) =>
        new(session.Id, session.Owner, session.Owner, false, false);

    private async Task<UploadPart?> DescribeAsync(SessionRecord session, UploadSource source, long remaining, CancellationToken ct)
    {
        var (id, name, size, hash) = source;
        if (id is not null)
        {
            if (id.Length is 0 or > 128) return null;
            var result = await files.OpenContentAsync(Actor(session), id, false, ct);
            await using var stream = result.Content;
            if (stream is null || result.Size < 0 || result.Size > remaining) return null;
            name = result.Name;
            size = result.Size;
            using var digest = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            await CopyPartAsync(stream, size, Stream.Null, digest, ct);
            hash = Convert.ToHexStringLower(digest.GetHashAndReset());
        }
        if (name is null || !SessionFileValidator.IsSafeFileName(name) || name.StartsWith('.') ||
            size < 0 || size > remaining || hash is not { Length: 64 } || !hash.All(char.IsAsciiHexDigit)) return null;
        var maximum = SessionFileValidator.MaximumBytes(options, SessionFileValidator.MimeForName(name),
            artifacts.IsConfigured ? SessionFileStorageKind.S3 : SessionFileStorageKind.Pod);
        return size > maximum ? null : new(name, size, hash.ToLowerInvariant(), id);
    }

    public async Task<object> AskAsync(SessionRecord session, BrowserTarget browser, string lease,
        UploadRequest request, CancellationToken ct, ScheduledRun? run = null)
    {
        if (!Guid.TryParseExact(request.Id, "N", out _)) return new { state = "invalid" };
        async Task<object> Refuse(string reason)
        {
            if (run is not null) await store.RefuseAsync(session, lease, run, request.Id, ct, reason);
            return new { state = reason };
        }
        if (run is not null && (!request.RunOutput || request.Files is { Length: 0 } ||
            request.Files?.Any(source => source?.FileId is not null) == true)) return await Refuse("routine");
        if (request.Files is not { Length: >= 1 and <= 10 } || request.ClientId is not { Length: > 0 and <= 64 }
            || request.Ref is not { Length: > 0 and <= 64 }) return await Refuse("invalid");
        var parts = new List<UploadPart>();
        long remaining = Limit;
        foreach (var source in request.Files)
        {
            if (source is null || await DescribeAsync(session, source, remaining, ct) is not { } part)
                return await Refuse("invalid");
            remaining -= part.Size;
            parts.Add(part);
        }
        string? id;
        // A second replica must not replace the field of a request waiting for
        // approval. Release the lock before notifying or waiting for the owner.
        await using (await locks.AcquireAsync("upload:" + session.Id, ct))
        {
            if (await store.StatusAsync(session, request.Id, ct, run) is { } existing)
                return new { id = request.Id, state = existing };
            if (await store.BusyAsync(session, request.ClientId, ct)) return await Refuse("busy");
            var field = await runtime.UploadAsync(browser, lease, new { request.ClientId, request.Ref, count = parts.Count }, null, ct);
            if (field.Error == "browser_upload_https") return await Refuse("https");
            if (field.Error is "stale_browser_reference" or "browser_connection_lost") return await Refuse("page_changed");
            if (field.Ticket is null || field.Site is null || field.Label is null) return await Refuse("field");
            var masked = await sessions.MaskSessionTextsAsync(session.Id, [field.Site, field.Label, ..parts.Select(p => p.Name)], ct);
            // Never ask the owner to approve an obscured destination.
            if (masked[0] != field.Site) return await Refuse("field");
            var label = string.Concat(masked[1].Where(c => !char.IsControl(c)).Take(160));
            var items = parts.Select((p, i) => new UploadItem(masked[i+2], p.Size, p.FileId)).ToArray();
            // Keep only display names. Sending an unmasked name would also disclose it to the website.
            var manifest = parts.Select((p, i) => p with { Name = items[i].Name }).ToArray();
            id = await store.BeginAsync(session, lease, new(request.ClientId, field.Ticket, field.Site, manifest), label, items, ct, request.Id, run);
            if (id is null) return await Refuse(run is null ? "busy" : "routine");
        }
        var state = await store.StatusAsync(session, id, ct, run);
        if (state != "pending") return new { id, state };
        var link = configuration["FrontendOrigin"]?.TrimEnd('/');
        var notice = "A website upload needs your approval. Open the session in AgentHub.";
        if (!string.IsNullOrEmpty(link)) notice += $" {link}/s/{session.Id}";
        await Task.WhenAll(notifiers.Where(n => n is not Ee.Sharing.SharedTelegramRelay)
            .Select(n => n.NotifyAsync(session, "question", notice, ct)));
        return new { id, state = "pending" };
    }

    public async Task<string> DeliverAsync(SessionRecord session, BrowserTarget browser, string lease, string id,
        Stream workspace, long? size, CancellationToken ct, ScheduledRun? run = null)
    {
        var target = await store.ClaimAsync(session, id, lease, ct, run);
        if (target is null) return await store.StatusAsync(session, id, ct, run) ?? "page_changed";
        var state = "unconfirmed";
        try
        {
            if (size != target.Files.Where(p => p.FileId is null).Sum(p => p.Size)) return state = "changed";
            using var content = new Selection(files, Actor(session), target.Files, workspace, ct);
            var metadata = new
            {
                target.ClientId, target.Site, target.Ticket,
                Files = target.Files.Select(p => new { p.Name, p.Size, p.Sha256 })
            };
            UploadReply reply;
            try { reply = await runtime.UploadAsync(browser, lease, metadata, content, ct); }
            catch (Exception) when (content.SourceFailed) { return state = "changed"; }
            return state = reply.Uploaded ? "uploaded" : reply.Error switch
            {
                "browser_upload_full" => "full",
                "browser_upload_changed" => "changed",
                "browser_upload_unconfirmed" => "unconfirmed",
                _ => "page_changed"
            };
        }
        finally { await store.FinishAsync(session, id, state, CancellationToken.None); }
    }

    // The supervisor verifies every digest before attaching the local paths.
    private sealed class Selection(ISessionFileService files, SessionFileActor actor, UploadPart[] parts,
        Stream workspace, CancellationToken cancellation) : HttpContent
    {
        public bool SourceFailed { get; private set; }

        protected override bool TryComputeLength(out long length)
        {
            length = parts.Sum(p => p.Size);
            return true;
        }

        protected override async Task SerializeToStreamAsync(Stream stream, TransportContext? context)
        {
            foreach (var part in parts)
            {
                if (part.FileId is null)
                    await CopyPartAsync(workspace, part.Size, stream, null, cancellation);
                else
                {
                    try
                    {
                        var current = await files.OpenContentAsync(actor, part.FileId, false, cancellation);
                        await using var input = current.Content;
                        if (input is null || current.Size != part.Size) throw new InvalidDataException();
                        await CopyPartAsync(input, part.Size, stream, null, cancellation);
                    }
                    catch (Exception error) when (error is SessionFileException or InvalidDataException or EndOfStreamException)
                    {
                        SourceFailed = true;
                        throw;
                    }
                }
            }
        }
    }

    private static async Task CopyPartAsync(Stream input, long size, Stream output, IncrementalHash? digest, CancellationToken ct)
    {
        var buffer = new byte[65536];
        while (size > 0)
        {
            var read = await input.ReadAsync(buffer.AsMemory(0, (int)Math.Min(size, buffer.Length)), ct);
            if (read == 0) throw new EndOfStreamException();
            digest?.AppendData(buffer, 0, read);
            await output.WriteAsync(buffer.AsMemory(0, read), ct);
            size -= read;
        }
    }
}
