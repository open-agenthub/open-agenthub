import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, open, rm, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MiB = 1024 * 1024;
const changed = () => new Error('browser_upload_changed');
const full = () => new Error('browser_upload_full');

// A File can be read long after the change event, even after its input is
// removed. Tie the paths to the document, independent of the tool connection.
export class BrowserUploads {
  selections = new Set();

  constructor(directory) {
    this.directory = directory;
  }

  async reset() {
    this.selections.clear();
    if (this.directory) await rm(this.directory, { recursive: true, force: true });
  }

  release(frameId, currentLoader) {
    for (const item of this.selections) {
      if (item.frame?.id === frameId && item.frame.loaderId !== currentLoader)
        void this.remove(item).catch(() => {});
    }
  }

  async remove(item) {
    if (item.folder) await rm(item.folder, { recursive: true, force: true, maxRetries: 3 });
    this.selections.delete(item);
  }

  async select(request, manifest, takeField) {
    if (!Array.isArray(manifest) || !manifest.length || manifest.length > 10) throw changed();
    let size = 0;
    for (const part of manifest) {
      const { name, size: length } = part ?? {};
      if (typeof name !== 'string' || !name.trim() || name === '.' || name === '..' ||
          Buffer.byteLength(name) > 255 || /[\\/\x00-\x1f]/.test(name) ||
          !Number.isSafeInteger(length) || length < 0 || (size += length) > 50 * MiB) throw changed();
    }
    // Reserve before yielding. The count also bounds empty files and directories.
    let reserved = size;
    for (const other of this.selections) reserved += other.size;
    if (reserved > 100 * MiB || this.selections.size >= 32) throw full();
    const item = { size };
    this.selections.add(item);
    let submitted = false;
    try {
      this.directory ??= await mkdtemp(join(tmpdir(), 'browser-uploads-'));
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const { bavail, bsize } = await statfs(this.directory);
      if (bavail * bsize < reserved + 16 * MiB) throw full();
      item.folder = await mkdtemp(join(this.directory, 'selection-'));
      const paths = await writeSelection(request, manifest, item.folder);
      const field = await takeField();
      const page = (await field.ownerFrame()).page();
      const session = await page.context().newCDPSession(page);
      try {
        const { id, loaderId } = (await session.send('Page.getFrameTree')).frameTree.frame;
        item.frame = { id, loaderId };
      } finally { await session.detach().catch(() => {}); }
      if (!this.selections.has(item) || request.aborted) throw changed();
      // With a local connection paths go to DOM.setFileInputFiles on the
      // held objectId. The page can start reading even if the reply is lost.
      submitted = true;
      await field.setInputFiles(paths, { timeout: 15000 });
      return { uploaded: true };
    } catch (error) {
      if (submitted) return { error: 'browser_upload_unconfirmed' };
      if (error.code === 'ENOSPC' || error.code === 'EDQUOT') throw full();
      throw error;
    } finally {
      if (!submitted) await this.remove(item);
    }
  }
}

// The stream has no boundaries between files. Consume exactly the approved
// length for each digest, including for adjacent empty files.
async function writeSelection(request, manifest, folder) {
  const paths = [];
  const input = request[Symbol.asyncIterator]();
  let chunk = Buffer.alloc(0);
  for (const [index, { name, size, sha256 }] of manifest.entries()) {
    const dir = join(folder, String(index));
    await mkdir(dir, { mode: 0o700 });
    const path = join(dir, name);
    const file = await open(path, 'wx', 0o600);
    const hash = createHash('sha256');
    try {
      let remaining = size;
      while (remaining) {
        if (!chunk.length) {
          const next = await input.next();
          if (next.done) throw changed();
          chunk = next.value;
        }
        const bytes = chunk.subarray(0, remaining);
        await file.writeFile(bytes);
        hash.update(bytes);
        chunk = chunk.subarray(bytes.length);
        remaining -= bytes.length;
      }
    } finally { await file.close(); }
    if (hash.digest('hex') !== sha256) throw changed();
    paths.push(path);
  }
  if (chunk.length || !(await input.next()).done) throw changed();
  return paths;
}
