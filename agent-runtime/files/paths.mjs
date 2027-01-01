import fs from 'node:fs';
import path from 'node:path';

function within(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

const SECRET_NAMES = new Set([
  '.mcp.json', '.env', 'auth.json', 'credentials.json', 'auth-profiles.json',
  '.git-credentials', 'hosts.yml', 'config.yml'
]);

export function sensitiveWorkspacePath(workspace, candidate) {
  const relative = path.relative(workspace, candidate);
  const parts = relative.split(path.sep);
  const name = parts.at(-1)?.toLowerCase() ?? '';
  return parts.some(part => part.toLowerCase() === '.agenthub') ||
    SECRET_NAMES.has(name) || name.startsWith('.env.') ||
    /\.(pem|key|p12|pfx)$/i.test(name);
}

export async function allowedSource(source, options = {}) {
  if (typeof source !== 'string' || !source || source.length > 4096 || !path.isAbsolute(source))
    throw new Error('file_source_not_allowed');
  const workspace = await fs.promises.realpath(options.workspace ?? process.env.AGENTHUB_WORKDIR ?? '/workspace');
  const managedRoot = await fs.promises.realpath(options.managedRoot ?? process.env.AGENTHUB_FILE_ROOT ?? '/workspace/.agenthub/files');
  let canonical;
  try { canonical = await fs.promises.realpath(source); }
  catch { throw new Error('file_source_not_allowed'); }
  const stat = await fs.promises.stat(canonical);
  if (!stat.isFile() || (!within(workspace, canonical) && !within(managedRoot, canonical)))
    throw new Error('file_source_not_allowed');
  if (within(workspace, canonical) && !within(managedRoot, canonical) && sensitiveWorkspacePath(workspace, canonical))
    throw new Error('file_source_not_allowed');
  return canonical;
}

export function safeDisplayName(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 255 || value.includes('\0'))
    throw new Error('invalid_file_name');
  // The backend refuses these in any file name (SessionFileValidator.IsSafeFileName) and did so
  // only at reservation, as a bare HTTP 400: a display name like "Before: main.png" made
  // present_file fail while the same file without it went through (#695). A title is what the
  // agent means by a display name, so the character is replaced rather than the call refused.
  const name = path.win32.basename(path.posix.basename(value.trim())).replace(/[<>:"|?*]/g, '_').trim();
  if (!name || name === '.' || name === '..' || /[\x00-\x1f\x7f-\x9f]/.test(name)) throw new Error('invalid_file_name');
  return name;
}
