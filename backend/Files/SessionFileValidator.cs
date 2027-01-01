using System.IO.Compression;
using System.Text;
using System.Xml;
using System.Xml.Linq;

namespace AgentHub.Api.Files;

public static class SessionFileValidator
{
    private const string DocxMime =
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    private const string PptxMime =
        "application/vnd.openxmlformats-officedocument.presentationml.presentation";
    private const string XlsxMime =
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

    private static readonly IReadOnlyDictionary<string, string> MimeByExtension =
        new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            [".svg"] = "image/svg+xml",
            [".png"] = "image/png",
            [".jpg"] = "image/jpeg",
            [".jpeg"] = "image/jpeg",
            [".webp"] = "image/webp",
            [".gif"] = "image/gif",
            [".pdf"] = "application/pdf",
            [".md"] = "text/markdown",
            [".markdown"] = "text/markdown",
            [".txt"] = "text/plain",
            [".docx"] = DocxMime,
            [".pptx"] = PptxMime,
            [".xlsx"] = XlsxMime,
            [".mp4"] = VideoContainerInspector.Mp4,
            [".webm"] = VideoContainerInspector.WebM,
        };

    private static readonly HashSet<string> ImageMimeTypes = new(StringComparer.OrdinalIgnoreCase)
    {
        "image/svg+xml",
        "image/png",
        "image/jpeg",
        "image/webp",
        "image/gif",
    };

    public static SessionFileValidationResult ValidateReservation(
        SessionFileOptions options,
        string name,
        string mimeType,
        long size,
        SessionFileStorageKind storage = SessionFileStorageKind.S3)
    {
        ArgumentNullException.ThrowIfNull(options);

        if (!IsSafeFileName(name))
        {
            return SessionFileValidationResult.Reject("unsupported_file_type");
        }

        var extension = Path.GetExtension(name);
        if (!MimeByExtension.TryGetValue(extension, out var expectedMime))
        {
            expectedMime = "application/octet-stream";
        }

        if (expectedMime != "application/octet-stream" &&
            !string.Equals(expectedMime, mimeType?.Trim(), StringComparison.OrdinalIgnoreCase))
        {
            return SessionFileValidationResult.Reject("content_type_mismatch");
        }

        if (size < 0 || size > MaximumBytes(options, expectedMime, storage))
        {
            return SessionFileValidationResult.Reject("file_too_large");
        }

        return SessionFileValidationResult.Accept();
    }

    /// <summary>
    /// The size ceiling for one file of this type.
    ///
    /// Without object storage a video is refused past the document limit, however high the video
    /// limit is set. That copy lives only on the pod and disappears when it stops, and the pod's
    /// own file store caps every file at the document limit (AGENTHUB_FILE_MAX_BYTES), so a larger
    /// reservation would only fail halfway through the transfer with nothing to show for it.
    /// </summary>
    public static long MaximumBytes(
        SessionFileOptions options,
        string mimeType,
        SessionFileStorageKind storage = SessionFileStorageKind.S3)
    {
        if (VideoContainerInspector.IsVideoMime(mimeType))
        {
            return storage == SessionFileStorageKind.Pod
                ? Math.Min(options.MaxVideoBytes, options.MaxDocumentBytes)
                : options.MaxVideoBytes;
        }

        return ImageMimeTypes.Contains(mimeType) ? options.MaxImageBytes : options.MaxDocumentBytes;
    }

    /// <summary>The largest single upload any type may reserve; the upload routes' body limit.</summary>
    public static long MaxUploadBytes(SessionFileOptions options) =>
        Math.Max(options.MaxVideoBytes, Math.Max(options.MaxImageBytes, options.MaxDocumentBytes));

    public static string MimeForName(string name) =>
        MimeByExtension.GetValueOrDefault(Path.GetExtension(name), "application/octet-stream");

    public static bool IsVideo(string name) =>
        MimeByExtension.TryGetValue(Path.GetExtension(name ?? ""), out var mime) &&
        VideoContainerInspector.IsVideoMime(mime);

    public static SessionFileValidationResult ValidateBatch(
        SessionFileOptions options,
        IReadOnlyCollection<SessionFileRecord> files)
    {
        ArgumentNullException.ThrowIfNull(options);
        ArgumentNullException.ThrowIfNull(files);

        if (files.Count > options.MaxMessageFiles)
        {
            return SessionFileValidationResult.Reject("attachment_count_exceeded");
        }

        long total = 0;
        foreach (var file in files)
        {
            if (file.Size > options.MaxMessageBytes - total)
            {
                return SessionFileValidationResult.Reject("attachment_bytes_exceeded");
            }

            total += file.Size;
        }

        return SessionFileValidationResult.Accept();
    }

    public static async Task<SessionFileValidationResult> DetectAsync(
        string name,
        Stream content,
        SessionFileOptions? options = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(content);
        options ??= new SessionFileOptions();

        if (!IsSafeFileName(name))
        {
            return SessionFileValidationResult.Reject("unsupported_file_type");
        }

        var expectedMime = MimeForName(name);
        if (VideoContainerInspector.IsVideoMime(expectedMime))
        {
            var video = await VideoContainerInspector.InspectAsync(
                content, expectedMime, options.MaxVideoBytes, ct);
            return video.Allowed
                ? SessionFileValidationResult.Accept(video.MimeType)
                : SessionFileValidationResult.Reject(video.Code!);
        }

        var bytes = await ReadBoundedAsync(content, options.MaxDocumentBytes, ct);
        if (bytes is null)
        {
            return SessionFileValidationResult.Reject("file_too_large");
        }

        // Unknown formats stay opaque even when their bytes resemble a previewable document.
        var detectedMime = expectedMime == "application/octet-stream" ? expectedMime
            : expectedMime == "image/svg+xml" ? DetectSvg(bytes)
            : DetectMime(bytes, Path.GetExtension(name));
        if (detectedMime is null)
        {
            return SessionFileValidationResult.Reject("unsupported_file_type");
        }

        if (!string.Equals(expectedMime, detectedMime, StringComparison.OrdinalIgnoreCase))
        {
            return SessionFileValidationResult.Reject("content_type_mismatch");
        }

        return SessionFileValidationResult.Accept(detectedMime);
    }

    private static string? DetectSvg(byte[] bytes)
    {
        try
        {
            using var input = new MemoryStream(bytes, writable: false);
            using var reader = XmlReader.Create(input, new XmlReaderSettings
            {
                DtdProcessing = DtdProcessing.Prohibit,
                XmlResolver = null,
                MaxCharactersInDocument = bytes.Length,
            });
            var document = XDocument.Load(reader);
            return document.Root?.Name == XName.Get("svg", "http://www.w3.org/2000/svg")
                ? "image/svg+xml" : null;
        }
        catch (XmlException) { return null; }
    }

    internal static bool IsSafeFileName(string? name)
    {
        if (string.IsNullOrWhiteSpace(name) || name is "." or ".." || name.Length > 255 ||
            !string.Equals(name, Path.GetFileName(name), StringComparison.Ordinal))
        {
            return false;
        }

        return name.IndexOfAny(new[] { '<', '>', ':', '"', '/', '\\', '|', '?', '*' }) < 0 &&
            name.All(ch => !char.IsControl(ch));
    }

    private static async Task<byte[]?> ReadBoundedAsync(
        Stream content,
        long maximumBytes,
        CancellationToken ct)
    {
        if (maximumBytes > int.MaxValue - 1)
        {
            throw new ArgumentOutOfRangeException(nameof(maximumBytes));
        }

        var originalPosition = content.CanSeek ? content.Position : (long?)null;
        using var buffer = new MemoryStream();
        var chunk = new byte[81920];
        long total = 0;

        try
        {
            while (true)
            {
                var read = await content.ReadAsync(chunk.AsMemory(0, chunk.Length), ct);
                if (read == 0)
                {
                    return buffer.ToArray();
                }

                total += read;
                if (total > maximumBytes)
                {
                    return null;
                }

                await buffer.WriteAsync(chunk.AsMemory(0, read), ct);
            }
        }
        finally
        {
            if (originalPosition.HasValue)
            {
                content.Position = originalPosition.Value;
            }
        }
    }

    private static string? DetectMime(byte[] bytes, string extension)
    {
        var span = bytes.AsSpan();
        if (span.StartsWith(new byte[] { 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a }))
        {
            return "image/png";
        }

        if (span.StartsWith(new byte[] { 0xff, 0xd8, 0xff }))
        {
            return "image/jpeg";
        }

        if (span.StartsWith("GIF87a"u8) || span.StartsWith("GIF89a"u8))
        {
            return "image/gif";
        }

        if (span.Length >= 12 && span[..4].SequenceEqual("RIFF"u8) &&
            span.Slice(8, 4).SequenceEqual("WEBP"u8))
        {
            return "image/webp";
        }

        if (span.StartsWith("%PDF-"u8))
        {
            return "application/pdf";
        }

        if (span.StartsWith("PK\u0003\u0004"u8))
        {
            return DetectOfficeMime(bytes);
        }

        if (IsUtf8Text(bytes))
        {
            return extension.Equals(".md", StringComparison.OrdinalIgnoreCase) ||
                extension.Equals(".markdown", StringComparison.OrdinalIgnoreCase)
                    ? "text/markdown"
                    : "text/plain";
        }

        return null;
    }

    private static string? DetectOfficeMime(byte[] bytes)
    {
        const int maxEntries = 4096;
        const long maxContentTypesBytes = 256 * 1024;
        try
        {
            using var stream = new MemoryStream(bytes, writable: false);
            using var archive = new ZipArchive(stream, ZipArchiveMode.Read);
            var contentTypes = archive.GetEntry("[Content_Types].xml");
            if (archive.Entries.Count > maxEntries || contentTypes is null ||
                contentTypes.Length > maxContentTypesBytes)
            {
                return null;
            }

            using var reader = new StreamReader(
                contentTypes.Open(), new UTF8Encoding(false, true), detectEncodingFromByteOrderMarks: true);
            var buffer = new char[maxContentTypesBytes + 1];
            var total = 0;
            while (total < buffer.Length)
            {
                var read = reader.Read(buffer, total, buffer.Length - total);
                if (read == 0) break;
                total += read;
            }
            if (total > maxContentTypesBytes) return null;
            var xml = new string(buffer, 0, total);
            if (xml.Contains("wordprocessingml.document.main+xml", StringComparison.Ordinal))
            {
                return DocxMime;
            }

            if (xml.Contains("presentationml.presentation.main+xml", StringComparison.Ordinal))
            {
                return PptxMime;
            }

            if (xml.Contains("spreadsheetml.sheet.main+xml", StringComparison.Ordinal))
            {
                return XlsxMime;
            }
        }
        catch (InvalidDataException)
        {
            return null;
        }
        catch (DecoderFallbackException)
        {
            return null;
        }

        return null;
    }

    private static bool IsUtf8Text(byte[] bytes)
    {
        if (bytes.Length == 0 || bytes.Contains((byte)0))
        {
            return false;
        }

        try
        {
            var text = new UTF8Encoding(false, true).GetString(bytes);
            return text.All(ch => !char.IsControl(ch) || ch is '\r' or '\n' or '\t');
        }
        catch (DecoderFallbackException)
        {
            return false;
        }
    }
}
