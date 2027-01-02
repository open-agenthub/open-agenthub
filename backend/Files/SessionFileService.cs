using AgentHub.Api.Models;
using AgentHub.Api.Services;
using AgentHub.Api.Storage;

namespace AgentHub.Api.Files;

public sealed record SessionFileActor(
    string SessionId,
    string Owner,
    string Principal,
    bool CanWrite,
    bool CanManage);

public sealed record ReserveSessionFileCommand(
    string Name,
    string MimeType,
    long Size,
    string? BatchId,
    string Source);

public sealed record FileUploadDescriptor(
    string Kind,
    string Url,
    IReadOnlyDictionary<string, string> Headers);

public sealed record ReserveFileResult(
    SessionFileRecord File,
    FileUploadDescriptor Upload);

public sealed record FileContentResult(
    Stream? Content,
    string? RedirectUrl,
    string MimeType,
    string Name,
    long Size,
    ByteRange? Range = null)
{
    /// <summary>A range was asked for and none of its bytes exist: answered with 416.</summary>
    public bool RangeNotSatisfiable => Content is null && RedirectUrl is null;
}

public sealed class SessionFileException(string code, string? message = null)
    : Exception(message ?? code)
{
    public string Code { get; } = code;
}

public interface ISessionFileService
{
    Task<ReserveFileResult> ReserveAsync(
        SessionFileActor actor,
        ReserveSessionFileCommand request,
        CancellationToken ct = default);
    Task PutPodContentAsync(
        SessionFileActor actor,
        string fileId,
        Stream content,
        long? contentLength = null,
        CancellationToken ct = default);
    Task<SessionFileRecord> CompleteAsync(
        SessionFileActor actor,
        string fileId,
        CancellationToken ct = default);
    Task<IReadOnlyList<SessionFileRecord>> ListAsync(
        SessionFileActor actor,
        CancellationToken ct = default);
    Task<FileContentResult> OpenContentAsync(
        SessionFileActor actor,
        string fileId,
        bool allowRedirect = true,
        CancellationToken ct = default);
    /// <summary>
    /// Like <see cref="OpenContentAsync"/>, but serves only the requested range when there is
    /// one. The default ignores the range, which is a correct (if larger) answer to any request.
    /// </summary>
    Task<FileContentResult> OpenContentRangeAsync(
        SessionFileActor actor,
        string fileId,
        ByteRangeRequest? range,
        bool allowRedirect = true,
        CancellationToken ct = default) =>
        OpenContentAsync(actor, fileId, allowRedirect, ct);
    Task<IReadOnlyList<FileDeletion>> DeletionsAsync(string sessionId, CancellationToken ct) =>
        throw new NotSupportedException();
    Task<FileRemovalResult> DeleteAgentFileAsync(SessionFileActor actor, string id, Guid batch, CancellationToken ct) =>
        throw new NotSupportedException();
    /// <summary>Destroys a completed file: its record, its bytes and its Office preview.</summary>
    Task DeleteAsync(
        SessionFileActor actor,
        string fileId,
        CancellationToken ct = default);
    /// <summary>Abandons an upload that never completed, releasing its reservation.</summary>
    Task CancelUploadAsync(
        SessionFileActor actor,
        string fileId,
        CancellationToken ct = default);
    Task<SessionFilePresentation?> GetPresentationAsync(
        SessionFileActor actor,
        CancellationToken ct = default);
    Task<SessionFilePresentation> SetPresentationAsync(
        SessionFileActor actor,
        string? fileId,
        CancellationToken ct = default);
    Task DeleteSessionFilesAsync(string sessionId, CancellationToken ct = default);
}

public sealed class SessionFileService : ISessionFileService
{
    private static readonly IReadOnlyDictionary<string, string> NoHeaders =
        new Dictionary<string, string>();

    private readonly ISessionFileRegistry _registry;
    private readonly IArtifactStore _artifacts;
    private readonly IAgentFileClient _agentFiles;
    private readonly ISessionService _sessions;
    private readonly SessionFileOptions _options;
    private readonly ILogger<SessionFileService> _log;

    public SessionFileService(
        ISessionFileRegistry registry,
        IArtifactStore artifacts,
        IAgentFileClient agentFiles,
        ISessionService sessions,
        SessionFileOptions options,
        ILogger<SessionFileService>? logger = null)
    {
        _registry = registry;
        _artifacts = artifacts;
        _agentFiles = agentFiles;
        _sessions = sessions;
        _options = options;
        _log = logger ?? Microsoft.Extensions.Logging.Abstractions.NullLogger<SessionFileService>.Instance;
    }

    public async Task<ReserveFileResult> ReserveAsync(
        SessionFileActor actor,
        ReserveSessionFileCommand request,
        CancellationToken ct = default)
    {
        RequireWrite(actor);
        var storageKind = _artifacts.IsConfigured
            ? SessionFileStorageKind.S3
            : SessionFileStorageKind.Pod;
        var validation = SessionFileValidator.ValidateReservation(
            _options, request.Name, request.MimeType, request.Size, storageKind);
        if (!validation.Allowed)
        {
            throw new SessionFileException(validation.Code!);
        }

        // Opaque formats must never inherit an active content type supplied by the uploader.
        request = request with { MimeType = SessionFileValidator.MimeForName(request.Name) };
        SessionInfo? liveSession = null;
        if (storageKind == SessionFileStorageKind.Pod)
        {
            liveSession = await GetLiveSessionAsync(actor, ct);
        }

        var id = Guid.NewGuid().ToString("n");
        var extension = Path.GetExtension(request.Name).ToLowerInvariant();
        var locator = storageKind == SessionFileStorageKind.S3
            ? IArtifactStore.SessionFileKey(actor.Owner, actor.SessionId, id, request.Name)
            : $"{id}/{request.Name}";
        var file = new SessionFileRecord(
            id,
            actor.SessionId,
            actor.Owner,
            request.Name,
            extension,
            request.MimeType,
            null,
            request.Size,
            storageKind,
            locator,
            SessionFileState.Reserved,
            IsOffice(extension) ? SessionFilePreviewState.Queued : SessionFilePreviewState.None,
            null,
            actor.Principal,
            string.IsNullOrWhiteSpace(request.Source) ? "user" : request.Source.Trim(),
            DateTime.UtcNow,
            null,
            storageKind == SessionFileStorageKind.Pod ? null : DateTime.UtcNow.AddMinutes(_options.ReservationMinutes));

        // A presigned URL only helps when the browser can reach object storage. With the
        // usual cluster-internal endpoint it cannot, so the bytes go through the API.
        var upload = storageKind == SessionFileStorageKind.S3 && _artifacts.CanServeBrowsersDirectly
            ? new FileUploadDescriptor(
                "presigned",
                _artifacts.PresignPut(locator, TimeSpan.FromMinutes(_options.PresignMinutes)),
                new Dictionary<string, string> { ["Content-Type"] = request.MimeType })
            : new FileUploadDescriptor(
                "proxy",
                $"/api/sessions/{Uri.EscapeDataString(actor.SessionId)}/files/{id}/content",
                NoHeaders);

        var reservation = await _registry.TryReserveAsync(
            file, _options.MaxSessionFiles, _options.MaxSessionBytes, ct);
        if (reservation == SessionFileReservationResult.CountExceeded)
        {
            throw new SessionFileException("session_file_count_exceeded");
        }
        if (reservation == SessionFileReservationResult.OwnerChanged)
        {
            throw new SessionFileException("session_owner_changed");
        }
        if (reservation == SessionFileReservationResult.BytesExceeded)
        {
            throw new SessionFileException("session_file_bytes_exceeded");
        }
        _ = liveSession;
        return new ReserveFileResult(file, upload);
    }

    public async Task PutPodContentAsync(
        SessionFileActor actor,
        string fileId,
        Stream content,
        long? contentLength = null,
        CancellationToken ct = default)
    {
        // Resolve before wrapping: SizeLimitedReadStream reports neither Length nor CanSeek.
        var length = contentLength ?? (content.CanSeek ? content.Length - content.Position : null);
        RequireWrite(actor);
        var file = await RequireFileAsync(actor.SessionId, fileId, ct);
        if (file.State != SessionFileState.Reserved)
        {
            throw new SessionFileException("file_state_conflict");
        }

        // S3-backed files take the same route whenever storage is not reachable from the
        // browser; the API streams them on rather than handing out a presigned URL.
        if (file.StorageKind == SessionFileStorageKind.S3)
        {
            await using var limitedS3 = new SizeLimitedReadStream(content, file.Size);
            try
            {
                await _artifacts.TryPutStreamAsync(
                    file.StorageLocator, limitedS3, file.DeclaredMimeType, length, ct);
            }
            catch (InvalidDataException)
            {
                throw new SessionFileException("file_too_large");
            }

            if (!await _registry.TransitionAsync(actor.SessionId, file.Id,
                    SessionFileState.Reserved, SessionFileState.Uploading, null, null, ct))
            {
                throw new SessionFileException("file_state_conflict");
            }
            return;
        }

        var liveSession = await GetLiveSessionAsync(actor, ct);
        await using var limited = new SizeLimitedReadStream(content, file.Size);
        try
        {
            await _agentFiles.PutAsync(liveSession, file, limited, ct);
        }
        catch (SessionFileException)
        {
            throw;
        }
        catch (InvalidDataException)
        {
            throw new SessionFileException("file_too_large");
        }

        if (!await _registry.TransitionAsync(actor.SessionId, file.Id,
                SessionFileState.Reserved, SessionFileState.Uploading, null, null, ct))
        {
            throw new SessionFileException("file_state_conflict");
        }
    }

    public async Task<SessionFileRecord> CompleteAsync(
        SessionFileActor actor,
        string fileId,
        CancellationToken ct = default)
    {
        RequireWrite(actor);
        var file = await RequireFileAsync(actor.SessionId, fileId, ct);
        // An S3 file reaches this point in one of two states, depending on how the bytes got
        // there. A presigned upload goes straight from the browser to storage, so the record is
        // still Reserved — the backend never saw it happen. A proxied upload streams through
        // PutPodContentAsync, which moves it to Uploading. Accepting only Reserved made every
        // proxied upload fail here with a 409 after the bytes had already been stored, which is
        // the only path available whenever storage is not reachable from the browser.
        var expected = file.StorageKind switch
        {
            SessionFileStorageKind.Pod => [SessionFileState.Uploading],
            _ => new[] { SessionFileState.Reserved, SessionFileState.Uploading }
        };
        if (Array.IndexOf(expected, file.State) < 0)
        {
            throw new SessionFileException("file_state_conflict");
        }
        // Transitions out of here have to start from the state the record is actually in.
        var current = file.State;

        Stream? source;
        if (file.StorageKind == SessionFileStorageKind.S3)
        {
            var metadata = await _artifacts.HeadAsync(file.StorageLocator, ct);
            if (metadata is null || metadata.Size != file.Size ||
                (!string.IsNullOrWhiteSpace(metadata.ContentType) &&
                 !string.Equals(metadata.ContentType, file.DeclaredMimeType, StringComparison.OrdinalIgnoreCase)))
            {
                await FailAsync(file, current, ct);
                throw new SessionFileException("storage_verification_failed");
            }

            source = await _artifacts.OpenReadAsync(file.StorageLocator, ct);
        }
        else
        {
            var liveSession = await GetLiveSessionAsync(actor, ct);
            if (!await _agentFiles.ExistsAsync(liveSession, file, ct))
            {
                await FailAsync(file, current, ct);
                throw new SessionFileException("storage_verification_failed");
            }

            source = await _agentFiles.OpenReadAsync(liveSession, file, ct);
        }

        if (source is null)
        {
            await FailAsync(file, current, ct);
            throw new SessionFileException("storage_verification_failed");
        }

        if (SessionFileValidator.IsVideo(file.Name))
        {
            await using (source)
            {
                // Inspected while streaming rather than buffered: a video may exceed the
                // document limit BufferAsync is bounded by, and only its container structure,
                // not its frames, is needed to decide what it is.
                var video = await VideoContainerInspector.InspectAsync(
                    source, file.DeclaredMimeType, file.Size, ct);
                if (!video.Allowed || video.Size != file.Size)
                {
                    await FailAsync(file, current, ct);
                    throw new SessionFileException(video.Code switch
                    {
                        null or "file_too_large" => "storage_verification_failed",
                        _ => video.Code,
                    });
                }

                if (!await _registry.TransitionAsync(actor.SessionId, file.Id, current,
                        SessionFileState.Ready, video.MimeType, video.Size, ct))
                {
                    throw new SessionFileException("file_state_conflict");
                }
            }

            return await RequireFileAsync(actor.SessionId, file.Id, ct);
        }

        await using (source)
        {
            var buffered = await BufferAsync(source, _options.MaxDocumentBytes, ct);
            if (buffered is null || buffered.Length != file.Size)
            {
                await FailAsync(file, current, ct);
                throw new SessionFileException("storage_verification_failed");
            }

            await using var detectionStream = new MemoryStream(buffered, writable: false);
            var detected = await SessionFileValidator.DetectAsync(
                file.Name, detectionStream, _options, ct);
            if (!detected.Allowed)
            {
                await FailAsync(file, current, ct);
                throw new SessionFileException(detected.Code!);
            }

            if (!await _registry.TransitionAsync(actor.SessionId, file.Id, current,
                    SessionFileState.Ready, detected.DetectedMimeType, buffered.Length, ct))
            {
                throw new SessionFileException("file_state_conflict");
            }
        }

        return await RequireFileAsync(actor.SessionId, file.Id, ct);
    }

    public Task<IReadOnlyList<SessionFileRecord>> ListAsync(
        SessionFileActor actor,
        CancellationToken ct = default) => _registry.ListAsync(actor.SessionId, ct);

    public Task<FileContentResult> OpenContentAsync(
        SessionFileActor actor,
        string fileId,
        bool allowRedirect = true,
        CancellationToken ct = default) =>
        OpenContentRangeAsync(actor, fileId, null, allowRedirect, ct);

    public async Task<FileContentResult> OpenContentRangeAsync(
        SessionFileActor actor,
        string fileId,
        ByteRangeRequest? rangeRequest,
        bool allowRedirect = true,
        CancellationToken ct = default)
    {
        var file = await RequireReadyFileAsync(actor.SessionId, fileId, ct);
        var mimeType = file.DetectedMimeType ?? file.DeclaredMimeType;
        ByteRange? range = null;
        if (rangeRequest is not null)
        {
            range = rangeRequest.Resolve(file.Size);
            if (range is null)
            {
                return new FileContentResult(null, null, mimeType, file.Name, file.Size);
            }
        }
        if (file.StorageKind == SessionFileStorageKind.S3)
        {
            // Redirecting is cheaper, but only works if the client can reach storage, and the
            // presigned url it points at is browser-facing. A session pod is neither: it may have
            // no route to that host at all, and its fetch would follow the redirect carrying
            // X-Agent-Token, handing the session's callback token to the storage endpoint.
            // SVG and opaque downloads require our response headers, which storage cannot enforce.
            if (allowRedirect && _artifacts.CanServeBrowsersDirectly &&
                mimeType is not ("image/svg+xml" or "application/octet-stream"))
            {
                return new FileContentResult(
                    null,
                    _artifacts.PresignGet(
                        file.StorageLocator, TimeSpan.FromMinutes(_options.PresignMinutes)),
                    mimeType,
                    file.Name,
                    file.Size);
            }

            var objectStream = (range is null
                    ? await _artifacts.OpenReadAsync(file.StorageLocator, ct)
                    : await _artifacts.OpenReadRangeAsync(file.StorageLocator, range.From, range.Length, ct))
                ?? throw new SessionFileException("file_content_expired");
            return new FileContentResult(objectStream, null, mimeType, file.Name, file.Size, range);
        }

        var liveSession = await TryGetLiveSessionAsync(actor.Owner, actor.SessionId, ct);
        if (liveSession is null)
        {
            await ExpireReadyPodFileAsync(file, ct);
            throw new SessionFileException("file_content_expired");
        }
        var stream = range is null
            ? await _agentFiles.OpenReadAsync(liveSession, file, ct)
            : await _agentFiles.OpenReadRangeAsync(liveSession, file, range, ct);
        if (stream is null)
        {
            await ExpireReadyPodFileAsync(file, ct);
            throw new SessionFileException("file_content_expired");
        }
        return new FileContentResult(stream, null, mimeType, file.Name, file.Size, range);
    }

    private async Task ExpireReadyPodFileAsync(SessionFileRecord file, CancellationToken ct)
    {
        await _registry.TransitionAsync(file.SessionId, file.Id, SessionFileState.Ready,
            SessionFileState.Expired, null, null, ct);
        await _registry.ClearPresentationIfFileAsync(file.SessionId, file.Id, "system", ct);
    }

    public Task<IReadOnlyList<FileDeletion>> DeletionsAsync(string sessionId, CancellationToken ct) =>
        _registry.DeletionsAsync(sessionId, ct);

    public async Task<FileRemovalResult> DeleteAgentFileAsync(SessionFileActor actor, string id, Guid batch, CancellationToken ct)
    {
        RequireWrite(actor);
        var result = await _registry.RemoveAgentFileAsync(actor.SessionId, actor.Owner, id, batch, ct);
        if (result.Reason is not null) return new(id, null, false, result.Reason);
        foreach (var file in result.Removed) await DeleteContentAsync(actor, file, ct);
        return new(id, result.Removed[0].Name, true, null);
    }

    /// <summary>
    /// Deleting a file and cancelling an upload used to be one request that accepted any state.
    /// Apart, each says what it may touch: this one only a Ready file, so a stale "cancel" from a
    /// composer can never take a file that has since become part of the session by accident, and
    /// a delete from the Files pane cannot pull the reservation out from under an upload another
    /// collaborator — or the agent — still has in flight.
    /// </summary>
    public async Task DeleteAsync(
        SessionFileActor actor,
        string fileId,
        CancellationToken ct = default)
    {
        RequireWrite(actor);
        var file = await RequireFileAsync(actor.SessionId, fileId, ct);
        switch (file.State)
        {
            case SessionFileState.Ready:
                break;
            case SessionFileState.Reserved or SessionFileState.Uploading or SessionFileState.Failed:
                throw new SessionFileException("file_upload_pending");
            default:
                throw new SessionFileException("file_not_found");
        }

        // A converted Office preview is listed like any file but belongs to its document: the
        // document's preview pane fetches it by id. Deleting it alone would leave the document
        // pointing at a file that is gone, so it goes with the document instead.
        var listed = await _registry.ListAsync(actor.SessionId, ct);
        if (listed.Any(source => source.State == SessionFileState.Ready &&
                                 string.Equals(source.PreviewFileId, file.Id, StringComparison.Ordinal)))
        {
            throw new SessionFileException("file_is_preview");
        }

        await RemoveAsync(actor, file, SessionFileState.Ready, ct);
        if (file.PreviewFileId is { Length: > 0 } previewId &&
            listed.FirstOrDefault(candidate => candidate.Id == previewId) is
                { State: SessionFileState.Ready } preview)
        {
            try
            {
                await RemoveAsync(actor, preview, SessionFileState.Ready, ct);
            }
            catch (SessionFileException exception) when (exception.Code == "file_state_conflict")
            {
                // Removed concurrently; nothing of it is left to delete.
            }
        }
    }

    public async Task CancelUploadAsync(
        SessionFileActor actor,
        string fileId,
        CancellationToken ct = default)
    {
        RequireWrite(actor);
        var file = await RequireFileAsync(actor.SessionId, fileId, ct);
        // Only the reservation's own uploader (or the session owner) may give it up. A
        // collaborator sees no pending row of anyone else's in the UI, so a cancel for one is
        // either a guess or a stale id, and honouring it would break that upload mid-flight.
        if (!actor.CanManage && !string.Equals(file.Creator, actor.Principal, StringComparison.Ordinal))
        {
            throw new SessionFileException("file_access_denied");
        }
        if (file.State == SessionFileState.Ready)
        {
            throw new SessionFileException("file_upload_complete");
        }
        if (file.State is not (SessionFileState.Reserved or SessionFileState.Uploading or SessionFileState.Failed))
        {
            throw new SessionFileException("file_not_found");
        }

        await RemoveAsync(actor, file, file.State, ct);
    }

    /// <summary>
    /// Marks the record first, then drops the bytes. The transition is the commit point: once it
    /// lands nothing lists or serves the file, so a storage error afterwards only leaves bytes
    /// behind, never a listed file whose content is gone.
    /// </summary>
    private async Task RemoveAsync(
        SessionFileActor actor,
        SessionFileRecord file,
        SessionFileState expected,
        CancellationToken ct)
    {
        if (!await _registry.TransitionAsync(actor.SessionId, file.Id, expected,
                SessionFileState.Deleted, null, null, ct))
        {
            throw new SessionFileException("file_state_conflict");
        }
        await _registry.ClearPresentationIfFileAsync(file.SessionId, file.Id, actor.Principal, ct);
        await DeleteContentAsync(actor, file, ct);
    }

    private async Task DeleteContentAsync(SessionFileActor actor, SessionFileRecord file, CancellationToken ct)
    {
        try
        {
            if (file.StorageKind == SessionFileStorageKind.S3)
            {
                await _artifacts.DeleteAsync(file.StorageLocator, ct);
            }
            else
            {
                var session = await TryGetLiveSessionAsync(actor.Owner, actor.SessionId, ct);
                if (session is not null)
                {
                    await _agentFiles.DeleteAsync(session, file, ct);
                }
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception exception)
        {
            _log.LogWarning(exception, "Deferred cleanup required for session file {FileId}", AgentHub.Api.Auth.ApiKeyFailureLimiter.LogSafe(file.Id));
        }
    }

    public Task<SessionFilePresentation?> GetPresentationAsync(
        SessionFileActor actor,
        CancellationToken ct = default) =>
        _registry.GetPresentationAsync(actor.SessionId, ct);

    public async Task<SessionFilePresentation> SetPresentationAsync(
        SessionFileActor actor,
        string? fileId,
        CancellationToken ct = default)
    {
        RequireWrite(actor);
        if (fileId is not null)
        {
            await RequireReadyFileAsync(actor.SessionId, fileId, ct);
        }

        return await _registry.SetPresentationAsync(
            actor.SessionId, fileId, actor.Principal, ct);
    }

    public async Task DeleteSessionFilesAsync(
        string sessionId,
        CancellationToken ct = default)
    {
        var files = await _registry.ListAsync(sessionId, ct);
        foreach (var file in files)
        {
            if (file.StorageKind == SessionFileStorageKind.S3)
            {
                await _artifacts.DeleteAsync(file.StorageLocator, ct);
            }
            else
            {
                var session = await TryGetLiveSessionAsync(file.Owner, sessionId, ct);
                if (session is not null)
                {
                    await _agentFiles.DeleteAsync(session, file, ct);
                }
            }
        }

        await _registry.MarkSessionDeletedAsync(sessionId, ct);
    }

    private async Task<SessionInfo> GetLiveSessionAsync(
        SessionFileActor actor,
        CancellationToken ct)
    {
        return await TryGetLiveSessionAsync(actor.Owner, actor.SessionId, ct)
            ?? throw new SessionFileException("temporary_storage_unavailable");
    }

    private async Task<SessionInfo?> TryGetLiveSessionAsync(
        string owner,
        string sessionId,
        CancellationToken ct)
    {
        var session = await _sessions.GetSessionAsync(owner, sessionId, ct);
        return session is { Phase: "Running", PodIp: not null } ? session : null;
    }

    private async Task<SessionFileRecord> RequireFileAsync(
        string sessionId,
        string fileId,
        CancellationToken ct) =>
        await _registry.GetAsync(sessionId, fileId, ct)
            ?? throw new SessionFileException("file_not_found");

    private async Task<SessionFileRecord> RequireReadyFileAsync(
        string sessionId,
        string fileId,
        CancellationToken ct)
    {
        var file = await RequireFileAsync(sessionId, fileId, ct);
        if (file.State != SessionFileState.Ready)
        {
            throw new SessionFileException("file_not_ready");
        }

        return file;
    }

    private Task FailAsync(
        SessionFileRecord file,
        SessionFileState expected,
        CancellationToken ct) =>
        _registry.TransitionAsync(file.SessionId, file.Id, expected,
            SessionFileState.Failed, null, null, ct);

    private static void RequireWrite(SessionFileActor actor)
    {
        if (!actor.CanWrite)
        {
            throw new SessionFileException("file_access_denied");
        }
    }

    private static bool IsOffice(string extension) =>
        extension is ".docx" or ".pptx" or ".xlsx";

    private static async Task<byte[]?> BufferAsync(
        Stream source,
        long maximumBytes,
        CancellationToken ct)
    {
        using var output = new MemoryStream();
        var buffer = new byte[81920];
        long total = 0;
        while (true)
        {
            var read = await source.ReadAsync(buffer.AsMemory(), ct);
            if (read == 0)
            {
                return output.ToArray();
            }

            total += read;
            if (total > maximumBytes)
            {
                return null;
            }

            await output.WriteAsync(buffer.AsMemory(0, read), ct);
        }
    }

    internal sealed class SizeLimitedReadStream(Stream inner, long maximumBytes, Func<CancellationToken, Task>? progress = null) : Stream
    {
        private long _read;
        public override bool CanRead => inner.CanRead;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => _read; set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count)
        {
            var read = inner.Read(buffer, offset, count);
            Count(read);
            return read;
        }
        public override async ValueTask<int> ReadAsync(
            Memory<byte> buffer,
            CancellationToken ct = default)
        {
            var read = await inner.ReadAsync(buffer, ct);
            Count(read);
            if (progress is not null && read > 0) await progress(ct);
            return read;
        }
        /// <summary>
        /// The array overload has to be overridden too. The AWS SDK reads through it, and
        /// <see cref="Stream"/>'s default implementation of it routes to the synchronous
        /// <see cref="Read(byte[],int,int)"/> above — which on a Kestrel request body throws
        /// "Synchronous operations are disallowed", failing the upload after the request was
        /// already accepted. Overriding only the Memory version is not enough.
        /// </summary>
        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken ct)
            => ReadAsync(buffer.AsMemory(offset, count), ct).AsTask();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        protected override void Dispose(bool disposing)
        {
            base.Dispose(disposing);
        }
        private void Count(int read)
        {
            _read += read;
            if (_read > maximumBytes)
            {
                throw new InvalidDataException("The upload exceeds its reserved size.");
            }
        }
    }
}
