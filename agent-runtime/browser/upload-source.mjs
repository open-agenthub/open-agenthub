import { setTimeout as sleep } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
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
  routine: 'Use an HTTPS website allowed for this run and regular files in its output folder.',
  full: 'Browser upload space is full. Close finished tabs or reload the page before asking again.',
  changed: 'The file changed. Nothing was sent.',
  expired: 'The owner did not approve the request within 30 minutes.',
  cancelled: 'The upload was cancelled.',
  declined: 'The owner declined the upload.',
  unconfirmed: 'The website may already have the files. Check the page and do not retry automatically.'
};

function outcome(state, output) {
  if (output && state === 'busy') return { state, message: 'Another upload is in progress. Wait for it to finish before starting a new one.' };
  if (output && state === 'https') return { state, message: 'Routine uploads require HTTPS.' };
  if (output && state === 'invalid') return { state, message: `Check the file names and size limits. Use regular files under ${output}/.` };
  if (output && state === 'routine') return { state, message: `Use an HTTPS website allowed for this run and regular files under ${output}/. Hidden files and links are excluded.` };
  if (state === 'uploaded') return { state };
  if (!Object.hasOwn(messages, state)) state = 'unconfirmed';
  return { state, message: messages[state] };
}

async function selection(files, delivery, output) {
  const sources = [];
  const buffers = [];
  let remaining = limit;
  for (const { fileId, path } of files) {
    if ((output && fileId) || Boolean(path) === Boolean(fileId)) throw new Error('file_source_not_allowed');
    if (fileId) sources.push({ fileId });
    else {
      const { name, bytes } = await workspaceUpload(path, output, remaining);
      remaining -= bytes.length;
      sources.push({ name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
      if (delivery) buffers.push(bytes);
    }
  }
  return delivery ? Buffer.concat(buffers) : sources;
}

// Paths stay with this tool process. No timer or background operation can
// send files once a caller stops waiting.
const requests = new Map();
const pending = id => ({ id, state: 'pending', message: 'Continue with browser_upload_status using this id.' });

function finish(id, state, output = requests.get(id)?.output) {
  if (state === 'sending') return { id, state };
  requests.delete(id);
  return { id, ...outcome(state, output) };
}

export async function uploadSelection(backend, clientId, ref, files, signal, output) {
  if (!clientId) return outcome('page_changed');
  let sources, localRefusal;
  try { sources = await selection(files, false, output); }
  catch (error) {
    if (!output) return outcome('invalid');
    // Count refused selections in the run report without transmitting a local path.
    localRefusal = error.message === 'too_large' ? 'invalid' : 'routine';
    sources = [];
  }
  for (const [key, request] of requests) if (request.expires <= Date.now()) requests.delete(key);
  const id = randomUUID().replaceAll('-', '');
  const metadata = { id, clientId, ref, files: sources, ...(output && { runOutput: true }) };
  requests.set(id, { files, output, expires: Date.now() + 30 * 60_000 });
  // Repeat only registration with the same ID. The hub can return the
  // existing decision if its first response did not reach this process.
  for (let attempt = 0; attempt < 2; attempt++) {
    signal?.throwIfAborted();
    try {
      const { state } = await backend.requestUpload(metadata, signal);
      if (localRefusal) return finish(id, localRefusal);
      if (output && state === 'approved') return waitUpload(backend, id, 0, signal);
      return ['pending', 'approved'].includes(state) ? pending(id) : finish(id, state);
    } catch (error) {
      if (signal?.aborted) {
        await backend.cancelUpload(id).catch(() => {});
        requests.delete(id);
        throw error;
      }
    }
  }
  return localRefusal ? finish(id, localRefusal) : pending(id);
}

export async function cancelUpload(backend, id) {
  return finish(id, (await backend.cancelUpload(id)).state);
}

export async function waitUpload(backend, id, waitMinutes = 10, signal, output) {
  const deadline = Date.now() + waitMinutes * 60_000;
  do {
    signal?.throwIfAborted();
    let reply;
    try { reply = await backend.uploadStatus(id, signal); }
    catch { signal?.throwIfAborted(); }
    if (reply?.state === 'approved') {
      const request = requests.get(id);
      if (!request) return cancelUpload(backend, id);
      if (request.delivering) return { id, state: 'sending' };
      request.delivering = true;
      try {
        let bytes;
        try { bytes = await selection(request.files, true, request.output); } catch { bytes = null; }
        signal?.throwIfAborted();
        const result = await backend.deliverUpload(id, bytes, signal);
        return finish(id, result.state);
      } catch {
        signal?.throwIfAborted();
        // A lost response is not a reason to redeliver. The next status
        // read will see the durable claim or its final outcome.
        return pending(id);
      } finally { request.delivering = false; }
    }
    if (reply && reply.state !== 'pending') return finish(id, reply.state, output);
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(2000, remaining), undefined, { signal });
  } while (Date.now() < deadline);
  return pending(id);
}
