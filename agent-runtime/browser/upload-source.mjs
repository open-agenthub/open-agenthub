import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { safeDisplayName, sensitiveWorkspacePath } from '../files/paths.mjs';

const limit = 50 * 1024 * 1024;
const directory = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

// Pin each directory while opening its child. A path checked before an approval
// could otherwise point to different bytes when the owner answers.
export async function workspaceUpload(source, workspace = process.env.AGENTHUB_WORKDIR || '/workspace', remaining = limit) {
  if (typeof source !== 'string' || source.length > 4096 || !path.isAbsolute(source) ||
      source.includes('\0') || source.split('/').includes('..')) throw new Error('file_source_not_allowed');
  const relative = path.relative(workspace, source);
  const parts = relative.split('/');
  if (!relative || parts[0] === '..' || sensitiveWorkspacePath(workspace, source) ||
      parts.some(part => part.startsWith('.')))
    throw new Error('file_source_not_allowed');
  const name = safeDisplayName(parts.at(-1));
  const handles = [];
  try {
    handles.push(await open(workspace, directory));
    for (const [index, part] of parts.entries()) {
      const flags = index === parts.length - 1
        ? constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK : directory;
      handles.push(await open(`/proc/self/fd/${handles.at(-1).fd}/${part}`, flags));
    }
    const file = handles.at(-1);
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('file_source_not_allowed');
    if (stat.size > remaining) throw new Error('too_large');
    // Bound the read even if the producer is still writing the file.
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await file.stat();
    if (offset !== stat.size || after.nlink !== 1 || after.ctimeMs !== stat.ctimeMs)
      throw new Error('file_source_not_allowed');
    return { name, bytes: bytes.subarray(0, offset) };
  } catch (error) {
    throw new Error(error.message === 'too_large' ? 'too_large' : 'file_source_not_allowed');
  } finally {
    await Promise.all(handles.map(handle => handle.close()));
  }
}

const messages = {
  field: 'Choose a file input or the control that opens it. Several files need an input that accepts multiple files.',
  page_changed: 'The page changed. Open it and ask again.',
  https: 'Uploads require HTTPS except on loopback.',
  invalid: 'Use Files IDs or regular workspace files within the file limits. Hidden files and links are excluded.',
  busy: 'Another upload is waiting for the owner.',
  routine: 'This routine cannot request an upload.',
  changed: 'The file changed. Nothing was sent.',
  expired: 'The owner did not approve the request within 30 minutes.',
  declined: 'The owner declined the upload.',
  unconfirmed: 'The website may already have the files. Check the page and do not retry automatically.'
};

function outcome(state) {
  if (state === 'uploaded') return { state };
  if (!Object.hasOwn(messages, state)) state = 'unconfirmed';
  return { state, message: messages[state] };
}

async function selection(files, delivery) {
  const sources = [];
  const buffers = [];
  let remaining = limit;
  for (const { fileId, path } of files) {
    if (Boolean(path) === Boolean(fileId)) throw new Error('file_source_not_allowed');
    if (fileId) sources.push({ fileId });
    else {
      const { name, bytes } = await workspaceUpload(path, undefined, remaining);
      remaining -= bytes.length;
      sources.push({ name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
      if (delivery) buffers.push(bytes);
    }
  }
  return delivery ? Buffer.concat(buffers) : sources;
}

export async function uploadSelection(backend, clientId, ref, files) {
  if (!clientId) return outcome('page_changed');
  let sources;
  try { sources = await selection(files, false); } catch { return outcome('invalid'); }
  const { id, state } = await backend.requestUpload({ clientId, ref, files: sources });
  if (!id || state !== 'pending') return outcome(state);
  const deadline = Date.now() + 30 * 60_000;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 2000));
    const reply = await backend.uploadStatus(id);
    if (reply.state === 'pending') continue;
    if (reply.state !== 'approved') return outcome(reply.state);
    // Reopen only after consent. The supervisor checks the digest before the
    // website sees anything. A missing source also consumes the approval.
    let bytes;
    try { bytes = await selection(files, true); } catch { bytes = Buffer.alloc(0); }
    try { return outcome((await backend.deliverUpload(id, bytes)).state); }
    catch { return outcome('unconfirmed'); }
  }
  return outcome('expired');
}
