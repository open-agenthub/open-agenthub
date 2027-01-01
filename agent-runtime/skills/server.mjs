// The skill-library MCP server as the agent sees it: a stdio proxy in front of the hub's
// HTTP endpoint.
//
// Why a proxy rather than more tools on the hub: `upload_skill(path)` and
// `get_skill(out_dir)` are filesystem operations, and the hub is not on this filesystem.
// Without them a helper script has to be quoted into a tool call to get into the library
// and quoted back out to leave it, paying for every byte twice in context — which in
// practice meant larger scripts were never uploaded at all. Here the agent names a path.
//
// Why a byte-level proxy rather than a reimplementation: everything except those two
// arguments is forwarded untouched, including tools the hub grows later. The hub stays the
// single definition of the tools, their descriptions and their scoping rules; this file
// only adds the two arguments and the file handling behind them.

import fs from 'node:fs';
import path from 'node:path';
import sync from '../common/skills.js';
import { pathToFileURL } from 'node:url';
import { SkillsBackendClient } from './client.mjs';
import { collectSource, writeBundle } from './collect.mjs';

const PATH_ARGUMENT_DOC =
  'Local path to upload instead of inlining the files: a skill directory (its SKILL.md and '
  + 'the files next to it), a single helper script, or a .tar.gz. The content is read here in '
  + 'the session and sent straight to the hub, so it never passes through your context — a '
  + 'large script is no reason to skip the upload. With a directory or archive its SKILL.md is '
  + 'the skill body: leave content out then.';

// What content says when the proxy can fill it from the path. The hub needs content, since it
// cannot read this filesystem, and lists it as required; agents obeyed that with a placeholder
// ("see path") that then replaced the real SKILL.md, in every version of one skill (#175).
const CONTENT_WITH_PATH_DOC =
  ' Leave it out when path holds a SKILL.md; that file is used then. Passed together with such a '
  + 'path, it must be the complete SKILL.md, frontmatter included, and replaces the file.';

const OUT_DIR_ARGUMENT_DOC =
  'Directory to write the skill into (SKILL.md plus every extra file). The files are written '
  + 'here in the session, so their content never passes through your context — the result only '
  + 'names the paths. Use this instead of reading files one by one.';

/** Adds the two filesystem arguments to the schemas the hub advertises. */
export function augmentTools(toolsResult) {
  const tools = toolsResult?.tools;
  if (!Array.isArray(tools)) return toolsResult;
  for (const tool of tools) {
    const properties = tool?.inputSchema?.properties;
    if (!properties) continue;
    if (tool.name === 'upload_skill') {
      properties.path = { type: 'string', description: PATH_ARGUMENT_DOC };
      if (Array.isArray(tool.inputSchema.required)) {
        tool.inputSchema.required = tool.inputSchema.required.filter(name => name !== 'content');
      }
      if (properties.content) {
        properties.content = {
          ...properties.content,
          description: `${properties.content.description ?? ''}${CONTENT_WITH_PATH_DOC}`.trim()
        };
      }
      tool.description = `${tool.description} Prefer 'path' over 'files' whenever the files `
        + 'are already on disk.';
    }
    if (tool.name === 'get_skill') {
      properties.out_dir = { type: 'string', description: OUT_DIR_ARGUMENT_DOC };
    }
  }
  return toolsResult;
}

/** Appends the proxy's note to the instructions the hub returns on initialize. */
export function augmentInstructions(initializeResult) {
  if (typeof initializeResult?.instructions !== 'string') return initializeResult;
  initializeResult.instructions += '\nThis session reaches the library through its runtime, so '
    + 'files never need to pass through your context: upload_skill takes a local path (directory, '
    + 'script or .tar.gz) and get_skill takes out_dir to write the skill to disk.';
  return initializeResult;
}

/** A SKILL.md starts with its frontmatter; a placeholder such as "see path" does not. */
function looksLikeSkillMd(text) {
  return /^\uFEFF?\s*---\r?\n[\s\S]*?\r?\n---\s*(?:\r?\n|$)/.test(text);
}

function errorResult(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

function describeSkipped(skipped) {
  if (!skipped.length) return '';
  return `\nLeft out (${skipped.length}): ${skipped.join('; ')}`;
}

function formatSize(chars) {
  return chars >= 1024 ? `${(chars / 1024).toFixed(1)} KB` : `${chars} characters`;
}

export function createProxy(options = {}) {
  const client = options.client ?? new SkillsBackendClient();
  const deps = { fs: options.fs, run: options.run, tmpdir: options.tmpdir };

  const root = sync.skillsDirFor(options.env || process.env);
  const reads = new Map();
  const announced = new Set();

  function noticeFor(name, base) {
    // The manifest is editable session state. Only emit our own fixed wording
    // in the instructions, never arbitrary text from a folder.
    if (!sync.NAME_RE.test(name) || !base?.notice) return null;
    const version = Number(/is now v(\d+)/.exec(base.notice)?.[1]);
    return sync.conflictNotice(name, version);
  }

  function inLibrary(dir, name) {
    if (!root || path.basename(dir) !== name) return false;
    try {
      return fs.realpathSync(path.dirname(dir)) === fs.realpathSync(root);
    } catch {
      return path.dirname(dir) === root;
    }
  }

  function prepareUpload(message) {
    const args = { ...message.params.arguments };
    const source = typeof args.path === 'string' ? path.resolve(args.path) : null;
    // A pull can advance the managed folder independently of an external
    // copy or an inline read. Never use one of those bases for another.
    let base;
    if (source) {
      if (root && fs.existsSync(root) && fs.existsSync(source))
        base = sync.copyBase(root, source, args.name);
    } else {
      base = reads.get(args.name);
    }
    // Zero lets the hub create a new name but never silently overwrite an
    // existing one. Older proxies omit the field altogether.
    args.base_version ??= base?.version ?? 0;
    if (base?.id) args.base_id = base.id;
    return { ...message, params: { ...message.params, arguments: args } };
  }

  async function download(outDir, archive, skill) {
    const target = path.resolve(outDir);
    const refuse = (managed = false) => {
      const discard = managed ? ' To discard your edit, delete this skill folder and the next sync will restore the current library version.' : '';
      throw new Error('Local edits kept, use get_skill in another directory to compare.' + discard);
    };
    if (!skill || !root) {
      if (fs.existsSync(target) && (!fs.lstatSync(target).isDirectory() || fs.readdirSync(target).length)) refuse();
      return writeBundle(target, archive, deps);
    }
    const result = await sync.withSkillLock(root, fs, async () => {
      const managed = inLibrary(target, skill.name);
      const dir = managed ? path.join(root, skill.name) : target;
      const parent = path.dirname(managed ? root : dir);
      fs.mkdirSync(parent, { recursive: true });
      // Extract away from the live tree so removed and renamed files cannot
      // survive a download or leave a half-written skill visible to sync.
      const staging = fs.mkdtempSync(path.join(parent, '.skill-download-'));
      try {
        const { written } = await writeBundle(staging, archive, deps);
        const hash = sync.hashDirectory(staging, fs, true);
        if (fs.existsSync(dir)) {
          if (!fs.lstatSync(dir).isDirectory()) refuse();
          if (fs.readdirSync(dir).length) {
            const copy = sync.copyBase(root, dir, skill.name);
            const expected = managed ? sync.readManifest(root).hashes[skill.name]
              : copy?.dir === fs.realpathSync(dir) && copy.hash;
            if (!expected || sync.hashDirectory(dir, fs, true) !== expected) refuse(managed && sync.readManifest(root).skills.includes(skill.name));
          }
        }
        fs.mkdirSync(root, { recursive: true });
        const previous = staging + '.old';
        if (fs.existsSync(dir)) fs.renameSync(dir, previous);
        try {
          fs.renameSync(staging, dir);
        } catch (error) {
          if (fs.existsSync(previous)) fs.renameSync(previous, dir);
          throw error;
        }
        fs.rmSync(previous, { recursive: true, force: true });
        if (managed) sync.recordBase(root, skill, hash, true);
        else sync.recordCopy(root, dir, skill, hash);
        return { dir, written: written.map(file => path.join(dir, path.relative(staging, file))) };
      } finally {
        fs.rmSync(staging, { recursive: true, force: true });
      }
    });
    if (result.skippedReason) throw new Error('Skills are syncing, retry get_skill.');
    return result;
  }

  /** upload_skill(path): read the files here, hand the hub an ordinary inline upload. */
  async function uploadFromPath(request) {
    const args = { ...request.params.arguments };
    const source = args.path;
    delete args.path;

    const collected = await collectSource(source, deps);
    if (!args.content && !collected.content) {
      return errorResult(
        `No SKILL.md found at ${collected.source} and no content argument given. Pass content, or `
        + 'put a SKILL.md next to the files.');
    }
    let replaced = '';
    if (args.content && collected.content && args.content !== collected.content) {
      if (!looksLikeSkillMd(args.content)) {
        const preview = args.content.length > 60 ? `${args.content.slice(0, 60)}…` : args.content;
        return errorResult(
          `content "${preview}" is not a SKILL.md (it has no --- frontmatter), and ${collected.source} `
          + `has one (${formatSize(collected.content.length)}). Leave content out to upload that file, or `
          + 'pass the complete SKILL.md to replace it. Nothing was saved.');
      }
      replaced = `\nThe content argument replaced the SKILL.md at ${collected.source}; that file was not `
        + 'uploaded.';
    }
    if (!args.content) args.content = collected.content;
    // An explicit empty files array is how the agent clears a skill's files; a path upload
    // always replaces the set with what is on disk, which may legitimately be nothing.
    args.files = collected.files;

    const response = await client.rpc({ ...request, params: { ...request.params, arguments: args } });
    const result = response?.result;
    if (!result || result.isError) return response;

    const saved = result._meta?.skill;
    if (saved && collected.kind === 'directory') {
      if (root) {
        // The next pull also recognizes matching content if the lock
        // remains busy after this bounded wait.
        await sync.withSkillLock(root, fs, () => {
          const manifest = sync.readManifest(root);
          const hash = sync.hashPayload(args);
          // Never advance the base of a different local edit made while the
          // upload was in flight, or of files omitted from the upload.
          if (sync.hashDirectory(collected.source) !== hash) return;
          if (inLibrary(collected.source, saved.name))
            sync.recordBase(root, saved, hash, manifest.skills.includes(saved.name));
          else
            sync.recordCopy(root, collected.source, saved, hash);
        }, 1500);
      }
    }

    const read = collected.files.length === 1
      ? `1 file (${formatSize(collected.chars)})`
      : `${collected.files.length} files (${formatSize(collected.chars)})`;
    const existing = result.content?.[0]?.text ?? '';
    return {
      ...response,
      result: {
        ...result,
        content: [{
          type: 'text',
          text: `${existing}\nRead from ${collected.source} (${collected.kind}): ${read} — none of it `
            + `passed through your context.${describeSkipped(collected.skipped)}${replaced}`
        }]
      }
    };
  }

  /** get_skill(out_dir): forward the read, then put the files on disk from the bundle route. */
  async function getIntoDirectory(request) {
    const args = { ...request.params.arguments };
    const outDir = args.out_dir;
    delete args.out_dir;
    if (args.file) {
      return errorResult("Pass either 'file' (read one file as text) or 'out_dir' (write them all "
        + 'to disk), not both.');
    }

    const response = await client.rpc({ ...request, params: { ...request.params, arguments: args } });
    const result = response?.result;
    if (!result || result.isError) return response;

    // Older hubs include the revision only in the first line. Pin their bundle
    // too so even a mixed rollout keeps a fetched folder out of automatic import.
    const header = /^skill: ([a-z0-9-]+) \(v(\d+), (?:project|personal|shared), id ([a-zA-Z0-9-]+)\)/.exec(
      result.content?.[0]?.text || '');
    const skill = result._meta?.skill || (header && { name: header[1], version: Number(header[2]), id: header[3] });
    const archive = await client.bundle(skill?.id ?? args.name, skill?.version ?? args.version);
    const { dir, written } = await download(outDir, archive, skill);
    // Reported the way the library stores them, so the names in the reply match the names
    // the skill's own files have.
    const relative = written.map(file => path.relative(dir, file).split(path.sep).join('/')).sort();
    const skillMd = written.find(file => path.basename(file) === 'SKILL.md');
    const extras = relative.filter(file => file !== 'SKILL.md');

    const existing = result.content?.[0]?.text ?? '';
    return {
      ...response,
      result: {
        ...result,
        content: [{
          type: 'text',
          text: `${existing}\n\nWritten to ${dir}: `
            + `${extras.length === 0 ? 'SKILL.md only' : `SKILL.md and ${extras.length} file(s) — ${extras.join(', ')}`}`
            + `${skillMd ? '' : ' (no SKILL.md in the bundle)'}`
        }]
      }
    };
  }

  /** Handles one JSON-RPC message; null means the message needs no reply. */
  async function handle(message) {
    const response = await forward(message);
    const result = response?.result;
    const skill = result?._meta?.skill;
    if (skill && message.params?.name === 'get_skill' && !message.params.arguments?.out_dir) {
      // After two different inline reads the proxy cannot tell which one
      // was edited. Keep that ambiguity until an explicit save.
      const prior = reads.get(skill.name);
      const same = prior?.id === skill.id && prior?.version === skill.version;
      reads.set(skill.name, prior === undefined || same ? skill : null);
    }
    if (skill && message.params?.name === 'upload_skill') reads.delete(skill.name);
    if (root && result && !result.isError && (message.method === 'initialize' || result.content)) {
      for (const [name, base] of Object.entries(sync.readManifest(root).bases)) {
        if (!sync.NAME_RE.test(name) || !fs.existsSync(path.join(root, name))) continue;
        const notice = sync.undoNotice(name, base) || noticeFor(name, base);
        if (!notice || announced.has(notice)) continue;
        if (message.method === 'initialize') result.instructions += '\n' + notice;
        else result.content.push({ type: 'text', text: notice });
        announced.add(notice);
      }
    }
    return response;
  }

  async function forward(message) {
    const isToolCall = message?.method === 'tools/call' && message.params?.arguments;
    if (isToolCall) {
      const name = message.params.name;
      const args = message.params.arguments;
      try {
        if (name === 'upload_skill') message = prepareUpload(message);
        if (name === 'upload_skill' && typeof args.path === 'string' && args.path.length > 0)
          return reply(message, await uploadFromPath(message));
        if (name === 'get_skill' && typeof args.out_dir === 'string' && args.out_dir.length > 0)
          return reply(message, await getIntoDirectory(message));
      } catch (error) {
        return reply(message, errorResult(describeError(error)));
      }
    }

    const response = await client.rpc(message);
    if (!response) return null;
    if (message?.method === 'tools/list' && response.result) augmentTools(response.result);
    if (message?.method === 'initialize' && response.result) augmentInstructions(response.result);
    return response;
  }

  /** Wraps a tool result (or a full response) into the reply for this request. */
  function reply(message, resultOrResponse) {
    if (resultOrResponse && typeof resultOrResponse === 'object' && 'jsonrpc' in resultOrResponse)
      return resultOrResponse;
    return { jsonrpc: '2.0', id: message.id ?? null, result: resultOrResponse };
  }

  return { handle };
}

function describeError(error) {
  const message = error instanceof Error ? error.message : String(error);
  // The path errors name the path the agent passed, which is exactly what it needs to fix
  // the call; the backend codes are opaque on purpose and stay as they are.
  return message.startsWith('skills_')
    ? message.replace(/^skills_/, '').replace(/_/g, ' ')
    : `skill operation failed: ${message}`;
}

/**
 * Runs the proxy over stdio. MCP's stdio transport frames messages as one JSON object per
 * line, so a partial line is held until its newline arrives rather than parsed and dropped.
 */
export async function run(proxy, input = process.stdin, output = process.stdout) {
  input.setEncoding('utf8');
  let buffer = '';
  let queue = Promise.resolve();

  for await (const chunk of input) {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      // Requests are answered in the order they arrived: a client is free to send the next
      // one before the previous reply, and reordered responses to a batch of reads read as
      // a protocol error rather than as slow file writes.
      queue = queue.then(async () => {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          output.write(`${JSON.stringify({
            jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' }
          })}\n`);
          return;
        }
        try {
          const response = await proxy.handle(message);
          if (response) output.write(`${JSON.stringify(response)}\n`);
        } catch (error) {
          if (message.id === undefined || message.id === null) return; // notification
          output.write(`${JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32603, message: describeError(error) }
          })}\n`);
        }
      });
    }
  }
  await queue;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await run(createProxy());
}
