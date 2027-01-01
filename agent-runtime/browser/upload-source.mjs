import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { safeDisplayName, sensitiveWorkspacePath } from '../files/paths.mjs';

const limit = 50 * 1024 * 1024;
const directory = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

// Pin each directory while opening its child. A path checked before an approval
// could otherwise point to different bytes when the owner answers.
export async function workspaceUpload(source, workspace = process.env.AGENTHUB_WORKDIR || '/workspace') {
  if (typeof source !== 'string' || source.length > 4096 || !path.isAbsolute(source) ||
      source.includes('\0') || source.split('/').includes('..')) throw new Error('file_source_not_allowed');
  const relative = path.relative(workspace, source);
  const parts = relative.split('/');
  if (!relative || parts[0] === '..' || sensitiveWorkspacePath(workspace, source) ||
      parts.some(part => ['.secrets', '.git', '.ssh', '.gnupg'].includes(part.toLowerCase())))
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
    if (stat.size > limit) throw new Error('too_large');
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
