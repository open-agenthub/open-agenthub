using AgentHub.Api.Files;

namespace AgentHub.Api.Models;

public sealed record WaitingForFiles(int Missing, int Total, DateTime Deadline, bool Confirming, bool ReadFailed);
public sealed record CreateWithFiles(CreateSessionRequest Session, StartFileSpec[] Files);
public sealed record StartFileSpec(string Name, string MimeType, long Size);
public sealed record StartFile(StartFileSpec Spec, string? Id = null, DateTime? UploadUntil = null, Guid? Upload = null);
public sealed record StartFiles(StartFile[] Files, DateTime Deadline, Guid Revision,
    bool Confirmed = false, string? Released = null, bool Expired = false, bool ReadFailed = false, bool Collected = false, string? FailedId = null, bool Started = false, string? StartedLaunch = null)
{
    public const string TimeoutReason = "The task did not start because its files did not arrive in time. Start a new task.";
    public static StartFiles New(StartFileSpec[] files, DateTime now) =>
        new(files.Select(spec => new StartFile(spec)).ToArray(), now.AddMinutes(30), Guid.NewGuid());

    public static string? Validate(StartFileSpec[] files, SessionFileOptions limits, SessionFileStorageKind storage)
    {
        if (files.Length == 0 || files.Length > Math.Min(5, limits.MaxMessageFiles)) return "Choose between one and five files.";
        var remaining = Math.Min(50L * 1024 * 1024, limits.MaxMessageBytes);
        foreach (var file in files)
        {
            // The composer's terminalSafeFile uses this alphabet. Names can appear in the first prompt.
            if (file is null || string.IsNullOrEmpty(file.Name) || !char.IsAsciiLetterOrDigit(file.Name[0]) && file.Name[0] != '_'
                || file.Name.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not ('.' or '_' or '-')))
                return "Rename the file using letters, numbers, dots, underscores or hyphens.";
            var check = SessionFileValidator.ValidateReservation(limits, file.Name, file.MimeType, file.Size, storage);
            if (!check.Allowed) return check.Code;
            if (file.Size > remaining) return "The files exceed the message size limit.";
            remaining -= file.Size;
        }
        return null;
    }
    // A paused or finished session can have a release without a delivery report.
    // Only the polling runtime knows that such a release is still unused.
    public bool CanExpire(DateTime now) => Released is null && Due(now);

    // A committed confirmation may never have reached the runtime. Only a
    // report from this launch retires the deadline for the current delivery.
    public bool Due(DateTime now) => Expired || (Released is null || StartedLaunch != Released)
        && (now >= Deadline.AddMinutes(30) || (now >= Deadline && !Confirmed && !Files.Any(file => file.UploadUntil > now)));

    public StartFiles? Begin(int index, Guid upload, DateTime now)
    {
        if (Confirmed || Released is not null || Expired || now >= Deadline || (uint)index >= Files.Length
            || (Files[index].Id is not null && Files[index].Id != FailedId) || Files[index].UploadUntil > now) return null;
        return WithFile(index, new(Files[index].Spec, Upload: upload, UploadUntil: now.AddMinutes(1))) with { FailedId = null, ReadFailed = false };
    }

    public StartFiles? Renew(int index, Guid upload, DateTime now) =>
        Confirmed || Due(now) || Files[index].Upload != upload ? null :
            WithFile(index, Files[index] with { UploadUntil = now.AddMinutes(1) });

    public StartFiles? Finish(int index, Guid upload, string? id, DateTime now)
    {
        if (Confirmed || Due(now) || Files[index].Upload != upload) return null;
        var updated = WithFile(index, new(Files[index].Spec, id));
        return updated with { Confirmed = updated.Files.All(file => file.Id is not null) };
    }

    public StartFiles? Retry(Guid revision, DateTime now)
    {
        if (!ReadFailed || Due(now) || Revision != revision || Released is not null) return null;
        return this with { ReadFailed = false, FailedId = null, Confirmed = true, Revision = Guid.NewGuid() };
    }

    public StartFiles? Confirm(Guid revision, DateTime now)
    {
        if (Due(now) || Released is not null || Revision != revision || Files.Any(file => file.UploadUntil > now)) return null;
        return Confirmed ? this : this with
        {
            Files = Files.Select(f => f.Id == FailedId ? new StartFile(f.Spec) : f).ToArray(),
            Confirmed = true, FailedId = null, ReadFailed = false, Revision = Guid.NewGuid()
        };
    }

    public StartFiles? GiveUp(Guid revision, string launch, DateTime now) =>
        !Expired && Revision == revision && Released == launch && Due(now)
            ? this with { Released = null, Expired = true } : null;

    public StartFiles? Acknowledge(Guid revision, string launch, string? failedId, DateTime now)
    {
        if (!Confirmed || Revision != revision || Due(now)) return null;
        if (Released is not null)
        {
            if (Released != launch) return null;
            if (failedId is null) return this;
            // A lost response can force the same launch to read again. A file may
            // have disappeared since then. Never reopen a turn already delivered.
            if (StartedLaunch == launch) return null;
        }
        if (failedId is not null && !Files.Any(file => file.Id == failedId)) return null;
        return failedId is not null ? this with { Released = null, FailedId = failedId, ReadFailed = true, Confirmed = false, Revision = Guid.NewGuid() }
            : this with { Released = launch };
    }

    public StartFiles WithFile(int index, StartFile file)
    {
        StartFile[] copy = [.. Files];
        copy[index] = file;
        return this with { Files = copy, Revision = Guid.NewGuid() };
    }
}
