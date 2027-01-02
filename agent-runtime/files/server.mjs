import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { FilesBackendClient } from './client.mjs';
import { allowedSource, safeDisplayName } from './paths.mjs';

const runtimeRoot = process.env.RUNTIME || fileURLToPath(new URL('../session-agent/', import.meta.url));
const runtimeRequire = createRequire(path.join(runtimeRoot, 'package.json'));
const { McpServer } = runtimeRequire('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = runtimeRequire('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = runtimeRequire('zod');
// A sibling file resolves against this module, never against the runtime root. The two are
// the same directory in the image and a level apart in the checkout, so a path relative to
// the root is correct in exactly one of them — and the one it was wrong in was production.
const localRequire = createRequire(import.meta.url);
const { LocalFileStore } = localRequire('./local-store.js');

const id = z.string().regex(/^[a-f0-9]{32}$/);
// Session ids are issued by the backend and only ever travel back to it url-encoded; the pattern
// is here to turn a pasted title or path into a clear schema error, not to guard the route.
const sessionId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const empty = z.object({}).strict();
const upload = z.object({
  path: z.string().min(1).max(4096),
  displayName: z.string().min(1).max(255).optional()
}).strict();
const present = z.object({
  fileId: id.optional(),
  path: z.string().min(1).max(4096).optional(),
  displayName: z.string().min(1).max(255).optional()
}).strict().superRefine((value, context) => {
  if ((value.fileId ? 1 : 0) + (value.path ? 1 : 0) !== 1)
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'exactly_one_file_source_required' });
  if (value.displayName && !value.path)
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'display_name_requires_path' });
});

const MIME = new Map([
  ['.svg', 'image/svg+xml'], ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'], ['.gif', 'image/gif'], ['.pdf', 'application/pdf'],
  ['.md', 'text/markdown'], ['.markdown', 'text/markdown'], ['.txt', 'text/plain'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  // Video is checked by content on the backend (H.264/AAC in MP4, VP8/VP9/AV1 in WebM) and never
  // returned inline by read_file: neither IMAGE nor TEXT below names it, so an agent gets the path.
  ['.mp4', 'video/mp4'], ['.webm', 'video/webm']
]);
const IMAGE = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const TEXT = new Set(['text/plain', 'text/markdown']);

/**
 * A display name without an extension takes the source's. The backend types a file by its name
 * alone, so "Login screen" for a PNG was stored as an opaque download with no preview — present_file
 * then "worked" and showed the user nothing. A name with an extension is left as the agent wrote it.
 */
function withSourceExtension(name, source) {
  const extension = path.extname(source);
  if (path.extname(name) || !extension) return name;
  const extended = `${name}${extension}`;
  if (extended.length > 255) throw new Error('invalid_file_name');
  return extended;
}

function metadata(value) {
  const structuredContent = value;
  return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent };
}

export function createFilesToolHandlers(options = {}) {
  const client = options.client ?? new FilesBackendClient();
  const workspace = options.workspace ?? process.env.AGENTHUB_WORKDIR ?? '/workspace';
  const managedRoot = options.managedRoot ?? process.env.AGENTHUB_FILE_ROOT ?? '/workspace/.agenthub/files';
  // What counts as small enough to be worth spending context on. A megabyte of text is not: the
  // agent holds the path either way, and inlining a file it would otherwise grep is the thing
  // read_file was changed to stop doing. An ordinary source file or README still fits.
  const maxTextBytes = options.maxTextBytes ?? 64 * 1024;
  const maxImageBytes = options.maxImageBytes ?? 20 * 1024 * 1024;
  // Where a downloaded file lands so the agent can grep it. Same store the message-attachment
  // path uses, so a file fetched either way is cached once.
  const store = options.store ?? new LocalFileStore({ root: managedRoot });
  const schemas = {
    list_display_capabilities: empty, list_files: empty,
    delete_files: z.object({ fileIds: z.array(id).min(1).max(50) }).strict(),
    read_file: z.object({ fileId: id }).strict(), upload_file: upload,
    present_file: present, dismiss_presentation: empty,
    list_project_files: z.object({ sessionId: sessionId.optional() }).strict(),
    fetch_project_file: z.object({ sessionId, fileId: id }).strict()
  };

  async function uploadPath(input) {
    await fs.promises.mkdir(managedRoot, { recursive: true, mode: 0o700 });
    const source = await allowedSource(input.path, { workspace, managedRoot });
    const name = withSourceExtension(safeDisplayName(input.displayName ?? path.basename(source)), source);
    const mimeType = MIME.get(path.extname(name).toLowerCase()) ?? 'application/octet-stream';
    const staging = path.join(managedRoot, '.outgoing');
    await fs.promises.mkdir(staging, { recursive: true, mode: 0o700 });
    const staged = path.join(staging, `${crypto.randomUUID()}-${name}`);
    const noFollow = fs.constants.O_NOFOLLOW ?? 0;
    const sourceHandle = await fs.promises.open(source, fs.constants.O_RDONLY | noFollow);
    let stat;
    try {
      stat = await sourceHandle.stat();
      if (!stat.isFile()) throw new Error('file_source_not_allowed');
      const output = fs.createWriteStream(staged, { flags: 'wx', mode: 0o600 });
      try {
        await pipeline(sourceHandle.createReadStream({ autoClose: false }), output);
      } catch (error) {
        await fs.promises.rm(staged, { force: true });
        throw error;
      }
    } finally {
      await sourceHandle.close();
    }
    try {
      const reserved = await client.reserve({ name, mimeType, size: stat.size });
      await client.upload(reserved.upload, fs.createReadStream(staged), mimeType);
      return await client.complete(reserved.file.id);
    } finally {
      await fs.promises.rm(staged, { force: true });
    }
  }

  /**
   * Makes sure a file exists on the pod's disk and returns its path.
   *
   * materialize reports a localPath only for pod-backed files; an S3-backed one has no local copy,
   * and requiring localPath made every such file unreadable — the agent reported file_not_found
   * for a file its own session listed as Ready.
   *
   * A path rather than the bytes, deliberately. The agent can then grep it, read ranges of it, or
   * hand it to a tool, and a large document never lands in the model's context. The bytes come
   * through the API rather than from the presigned url materialize also returns: that url expires
   * after PresignMinutes, so a read later than the listing failed with a signature error the agent
   * could only report as a missing file.
   */
  async function localise(file, open = () => client.contentStream(file.id)) {
    if (file.localPath) return file.localPath;

    const existing = await store.head(file.id);
    if (existing) {
      // A cached copy of the wrong size means the stored object changed since it was fetched;
      // start over rather than serve a stale file.
      if (existing.name === file.name && existing.size === file.size) return existing.path;
      await store.remove(file.id).catch(() => {});
    }

    const body = await open();
    const stream = typeof Readable.fromWeb === 'function'
      ? Readable.fromWeb(body)
      : Readable.from(body);
    const stored = await store.put(file.id, file.name, stream, file.size);
    // The record's size is what the quota was charged for and what completion verified, so a
    // mismatch means the object changed underneath us rather than a harmless rounding.
    if (stored.size !== file.size) {
      await store.remove(file.id).catch(() => {});
      throw new Error('file_not_found');
    }
    // put reports what it wrote but not where; head resolves the real path, having checked it did
    // not escape the managed root.
    const ready = await store.head(file.id);
    if (!ready) throw new Error('file_not_found');
    return ready.path;
  }

  /**
   * Returns the inline block for a file small enough to be worth putting in the reply, or null.
   *
   * Null is a routing decision, not a failure: the caller already holds a path, so a file that is
   * too large or not decodable is reported by path instead of refused. Returning an error here is
   * what made a 2 MB Markdown file unreadable — `file_text_too_large` with no path, for a file the
   * agent could have grepped.
   */
  async function inlineContent(file, localPath) {
    // One handle for the size check and the read, rather than stat-then-read on the path:
    // in between those two the path can point at something else, and the ceiling would
    // then be enforced against a file other than the one whose bytes end up in the reply.
    const handle = await fs.promises.open(localPath, 'r');
    try {
      const { size } = await handle.stat();
      if (IMAGE.has(file.mimeType)) {
        // Images get their own ceiling: they are returned base64-encoded rather than as text, so
        // the text limit has nothing to do with them.
        if (size > maxImageBytes) return null;
        const data = await handle.readFile();
        return { type: 'image', data: data.toString('base64'), mimeType: file.mimeType };
      }
      if (!TEXT.has(file.mimeType) || size > maxTextBytes) return null;
      const data = await handle.readFile();
      try {
        return { type: 'text', text: new TextDecoder('utf-8', { fatal: true }).decode(data) };
      } catch {
        // A .txt whose bytes are not valid UTF-8 used to fail the whole call with an opaque code.
        // The path is still good, so hand that over and let the agent choose an encoding.
        return null;
      }
    } finally {
      await handle.close();
    }
  }

  // The project routes answer 404 for "no such file" and "not yours to read" alike, on purpose.
  // Passing the status through would invite the agent to guess at which; file_not_found is all
  // it can know. Scoped to those routes so the session's own tools report what they always did.
  async function projectCall(call) {
    try { return await call(); }
    catch (error) {
      if (error instanceof Error && error.message.includes('files_backend_http_404'))
        throw new Error('file_not_found');
      throw error;
    }
  }

  const handlers = {
    list_display_capabilities: async () => metadata(await client.capabilities()),
    // The listing is metadata only, and a file id on its own does not tell the agent how to get
    // the bytes. One hint for the whole listing rather than a field per entry: a per-file url
    // would be both repetitive and unusable, since the agent must not hold the callback token.
    list_files: async () => metadata({
      files: await client.list(),
      hint: 'Call read_file with a fileId to put that file on this pod\'s disk and get its path.'
    }),
    delete_files: async ({ fileIds }) => metadata({
      ...await client.deleteFiles(fileIds),
      notice: 'Deleted files are removed immediately and permanently. There is no restore.'
    }),
    read_file: async ({ fileId }) => {
      const [file] = await client.materialize([fileId]);
      if (!file) throw new Error('file_not_found');
      // Every file is put on disk and reported by path, including the ones whose contents also
      // come back inline. The bytes are already being written on their way through, so the path
      // costs nothing — and without it the agent cannot copy an image or a Markdown file into its
      // working directory, which is the whole reason it asked.
      const localPath = await localise(file);
      const descriptor = {
        file: { id: file.id, name: file.name, mimeType: file.mimeType, size: file.size },
        localPath,
        readable: true,
        hint: 'The file is on disk at localPath — read, search, or copy it with your own file tools.'
      };
      // Returning a large document's bytes would fill the model's context with something it should
      // be reading selectively; with a path it can grep it, read a range, or hand it to a tool.
      const inline = await inlineContent(file, localPath);
      return inline
        ? { content: [inline, { type: 'text', text: JSON.stringify(descriptor) }], structuredContent: descriptor }
        : metadata(descriptor);
    },
    upload_file: async input => metadata(await uploadPath(input)),
    present_file: async input => {
      const file = input.path ? await uploadPath(input) : { id: input.fileId };
      return metadata(await client.present(file.id));
    },
    dismiss_presentation: async () => metadata(await client.dismiss()),
    list_project_files: async input => {
      const listed = await projectCall(() => client.projectFiles(input.sessionId));
      return metadata({
        files: listed?.files ?? [],
        truncated: Boolean(listed?.truncated),
        hint: listed?.truncated
          ? 'The listing was cut short. Pass sessionId to list one session\'s files completely.'
          : 'Call fetch_project_file with a sessionId and fileId to copy that file onto this pod\'s '
            + 'disk. Empty when this session has no project, is shared with someone, or no other '
            + 'session of the project has files.'
      });
    },
    // Never inline, unlike read_file. The point of sharing across sessions is to hand finished
    // output — screenshots, reports — from the session that made it to the one that uses it, and
    // that hand-over should cost a path, not the bytes of every screenshot in the model's context.
    // An agent that does want to look at one opens the path with its own tools.
    fetch_project_file: async input => {
      const listed = await projectCall(() => client.projectFiles(input.sessionId));
      // Name, type and size come from the backend's listing, not from the caller: the size is
      // the ceiling the download is cut off at, so it must not be something the model supplies.
      const entry = (listed?.files ?? []).find(
        file => file.id === input.fileId && file.sessionId === input.sessionId);
      if (!entry) throw new Error('file_not_found');
      const localPath = await projectCall(() => localise(
        entry, () => client.projectContentStream(input.sessionId, input.fileId)));
      return metadata({
        file: {
          id: entry.id, name: entry.name, mimeType: entry.mimeType, size: entry.size,
          sessionId: entry.sessionId, sessionTitle: entry.sessionTitle
        },
        localPath,
        hint: 'The file is on disk at localPath — read, search, or copy it with your own file tools.'
      });
    }
  };
  return { handlers, schemas };
}

export function createFilesServer(options = {}) {
  // Instructions, because a CLI that defers tool schemas shows the model little more than this
  // server's name, and results otherwise stayed on the pod's disk where the user cannot see them
  // (#585).
  const server = new McpServer({ name: 'agenthub_files', version: '1.0.0' }, {
    instructions: 'The session\'s Files, which the user sees in the web app. To show the user a '
      + 'result (an image, chart, PDF, HTML page, document or video), call present_file; to hand '
      + 'over a file without showing it, upload_file. list_files and read_file reach files the '
      + 'user added to this session.'
  });
  const { handlers, schemas } = createFilesToolHandlers(options);
  const descriptions = {
    list_display_capabilities: 'Report which file types and previews can be displayed.',
    delete_files: 'Permanently remove 1 to 50 explicit file IDs uploaded by this session’s agent. '
      + 'Only use when a limit is reached or the person asks. Never delete a result the person has not '
      + 'had a chance to fetch. Deletion is immediate and cannot be undone. Dismiss a presentation first.',
    list_files: 'List ready files and your failed uploads in this session: id, name, type and size. Use read_file to get the bytes.',
    // The description is what the model reads to decide whether to call the tool, so it has to say
    // that a path comes back — otherwise a model wanting a file on disk looks for another way and
    // concludes there is none. Only the input schema is cached by a connected client, so changing
    // the wording here takes effect for the next session without the stale-schema problem that
    // adding a parameter would hit (docs/development-log.md, 2026-09-29).
    read_file: 'Fetch a session file onto this pod\'s disk and return its path, so you can read, '
      + 'search or copy it. Small images and text files also come back inline.',
    upload_file: 'Upload a file from the workspace or managed output directory: images, PDF, '
      + 'SVG, documents, video, or any other file type (download-only without a safe preview).',
    present_file: 'Present an existing session file or upload and present a local file.',
    dismiss_presentation: 'Dismiss the shared file presentation.',
    // Two tools of their own instead of a flag on list_files and read_file. A connected client
    // caches a tool's input schema, so a parameter added to an existing tool is invisible to
    // every session already running (docs/development-log.md, 2026-09-29), and a flag would make
    // "whose file is this" a detail of every call rather than a choice of tool. As new tools the
    // existing two keep answering for this session alone, exactly as before.
    list_project_files: 'List ready files of the other sessions in this session\'s project (same '
      + 'owner): session id and title, file id, name, type and size. Read-only. Optional sessionId '
      + 'narrows it to one session.',
    fetch_project_file: 'Copy a file from another session of this project onto this pod\'s disk and '
      + 'return its path. The content is not returned inline. Take sessionId and fileId from '
      + 'list_project_files.'
  };
  for (const name of Object.keys(handlers)) {
    server.registerTool(name, { description: descriptions[name], inputSchema: schemas[name] }, async input => {
      try { return await handlers[name](input ?? {}); }
      catch (error) {
        return { content: [{ type: 'text', text: JSON.stringify(describeError(error)) }], isError: true };
      }
    });
  }
  return server;
}

function safeError(error) {
  const message = error instanceof Error ? error.message : '';
  const stable = ['files_backend_not_configured', 'files_backend_invalid_url', 'files_backend_response_too_large',
    'files_backend_invalid_json', 'files_upload_descriptor_invalid', 'file_source_not_allowed', 'invalid_file_name',
    // file_too_large is what LocalFileStore raises when a download runs past the size the record
    // was completed with. Absent from this list it degraded to files_operation_failed, which tells
    // the agent nothing it can act on. file_text_too_large is gone because read_file no longer
    // refuses a file for being large — it reports the path instead.
    'unsupported_file_type', 'file_not_found', 'file_too_large'];
  return stable.find(code => message.includes(code)) ?? (/files_backend_http_\d{3}/.exec(message)?.[0]) ?? 'files_operation_failed';
}

// What the agent can do about each failure. Keyed by the backend's own code where it sent one,
// since the same status means different things: a 400 is a refused name at reserve and a refused
// content at complete. Wording only — nothing here comes from the request or the response.
const HINTS = {
  unsupported_file_type: 'The backend refused the file name. Use a plain name with an extension '
    + 'and without control characters.',
  content_type_mismatch: 'The file\'s content does not match its extension. Keep the extension of '
    + 'the real format (e.g. .png for a PNG) in displayName, or leave displayName out.',
  file_too_large: 'The file is larger than this instance allows for its type '
    + '(list_display_capabilities shows the limits).',
  session_file_count_exceeded: 'This session has reached its file limit. Use delete_files for your own '
    + 'unneeded uploads or ask the user to delete files in Files. Keep results they have not had a chance to fetch.',
  session_file_bytes_exceeded: 'This session has reached its storage limit. Use delete_files for your own '
    + 'unneeded uploads or ask the user to delete files in Files. Keep results they have not had a chance to fetch.',
  file_not_found: 'No such file in this session. Take a fileId from list_files or upload_file.',
  file_not_ready: 'The file has not finished uploading. Upload it again with present_file and a path.',
  file_is_preview: 'That id is a generated preview, not a file. Present the original file\'s id.',
  temporary_storage_unavailable: 'Files are kept on the session pod here and it is not reachable yet. '
    + 'Try again in a moment.',
  storage_verification_failed: 'The upload did not arrive intact. Try again.',
  file_source_not_allowed: 'path must be an existing file under the workspace or the managed files '
    + 'directory, and not a credential file.',
  invalid_file_name: 'displayName must be a file name of at most 255 characters.'
};
const STATUS_HINTS = {
  401: 'The backend did not accept this session\'s token; the session may have been restarted.',
  403: 'This session may not change its files.',
  413: HINTS.file_too_large
};

/**
 * The tool's error result. `error` keeps the vocabulary agents and the tests already know; the
 * backend's code, the failed step and a hint say what to do next instead of a bare status.
 */
export function describeError(error) {
  const result = { error: safeError(error) };
  if (error instanceof Error && typeof error.code === 'string') result.code = error.code;
  if (error instanceof Error && typeof error.step === 'string') result.step = error.step;
  const status = error instanceof Error && Number.isInteger(error.status) ? error.status : undefined;
  const hint = HINTS[result.code] ?? HINTS[result.error] ?? STATUS_HINTS[status]
    ?? (status >= 500 ? 'The backend failed; try again.' : undefined);
  if (hint) result.hint = hint;
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await createFilesServer().connect(new StdioServerTransport());
