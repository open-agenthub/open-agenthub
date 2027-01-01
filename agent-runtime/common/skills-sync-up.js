'use strict';

// Upward sync: reports skills that were created locally inside the session
// (directories under ~/.claude/skills that the hub does NOT manage — see the
// manifest written by skills.js) back to the hub, where they are imported into
// the library (project scope when the session has one). The hub skips skills
// whose content is unchanged, so running this repeatedly is cheap.
//
// Called by the entrypoint after the downward sync (picks up dirs restored
// from the state archive) and by the session server on graceful shutdown.

const fs = require('node:fs');
const path = require('node:path');

const {
  readManifest, recordBase, writeManifest, withSkillLock, hashPayload, pullSkills, undoNotice,
  NAME_RE, MAX_CONTENT, MAX_FILES, safeFilePath
} = require('./skills');

const MAX_SKILLS = 50;
const MAX_SCAN_DEPTH = 3;

function readTextFile(file, fsImpl) {
  // A swap after the size check must not redirect the read or block sync on a pipe.
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  let fd;
  try {
    fd = fsImpl.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const stat = fsImpl.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_CONTENT) return null;
    const buffer = Buffer.alloc(stat.size + 1);
    let used = 0;
    while (used < buffer.length) {
      const count = fsImpl.readSync(fd, buffer, used, buffer.length - used);
      if (!count) break;
      used += count;
    }
    if (used > stat.size || buffer.subarray(0, used).includes(0)) return null;
    return buffer.toString('utf8', 0, used);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fsImpl.closeSync(fd);
  }
}

function collectFiles(dir, fsImpl) {
  const files = [];
  const walk = (current, prefix, depth) => {
    if (depth > MAX_SCAN_DEPTH || files.length >= MAX_FILES) return;
    for (const entry of fsImpl.readdirSync(current, { withFileTypes: true })) {
      if (files.length >= MAX_FILES) return;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(path.join(current, entry.name), relative, depth + 1);
        continue;
      }
      if (relative === 'SKILL.md' || !safeFilePath(relative)) continue;
      const content = readTextFile(path.join(current, entry.name), fsImpl);
      if (content !== null) files.push({ path: relative, content });
    }
  };
  walk(dir, '', 1);
  return files;
}

/** Extracts the frontmatter description, so imported skills stay discoverable. */
function extractDescription(skillMd) {
  const frontmatter = /^---\n([\s\S]*?)\n---/.exec(skillMd);
  if (!frontmatter) return '';
  const line = frontmatter[1].split('\n').find((l) => l.startsWith('description:'));
  return line ? line.slice('description:'.length).trim().replace(/^['"]|['"]$/g, '') : '';
}

/** Scans for unmanaged skill directories and builds the import payload. */
function collectLocalSkills(skillsDir, deps = {}) {
  const fsImpl = deps.fs || fs;
  if (!fsImpl.existsSync(skillsDir)) return [];
  const manifest = readManifest(skillsDir, fsImpl);
  const managed = new Set(manifest.skills);
  const skills = [];
  for (const entry of fsImpl.readdirSync(skillsDir, { withFileTypes: true })) {
    if (skills.length >= MAX_SKILLS) break;
    if (!entry.isDirectory() || managed.has(entry.name)) continue;
    if (!NAME_RE.test(entry.name) || entry.name.length > 64) continue;
    const dir = path.join(skillsDir, entry.name);
    const content = readTextFile(path.join(dir, 'SKILL.md'), fsImpl);
    if (!content) continue;
    const base = manifest.bases[entry.name];
    const skill = {
      // Zero means an untracked folder, distinct from legacy clients that
      // omit the field and have no way to report provenance.
      baseVersion: base?.version ?? 0,
      baseId: base?.id,
      name: entry.name,
      description: extractDescription(content),
      content,
      files: collectFiles(dir, fsImpl)
    };
    // Do not repeatedly fetch remote history for an unresolved, unchanged
    // folder. A local change makes it eligible for the next scan.
    if (deps.skipHeld && base?.heldHash === hashPayload(skill)) continue;
    skills.push(skill);
  }
  return skills;
}

async function syncUp(env = process.env, deps = {}) {
  const fetchImpl = deps.fetch || fetch;
  const home = env.HOME;
  const callback = env.AGENTHUB_CALLBACK_URL;
  const token = env.AGENTHUB_CALLBACK_TOKEN;
  if (!home || !callback || !token) return { sent: 0 };

  const dir = path.join(home, '.claude', 'skills');
  const fsImpl = deps.fs || fs;
  const skills = collectLocalSkills(dir, { ...deps, skipHeld: true });
  if (!skills.length) return { sent: 0 };

  // The parent terminates this process at eight seconds. Leave time to
  // record a successful import even when the pull owns the manifest.
  const deadline = Date.now() + 7000;
  const response = await fetchImpl(`${callback}/skills/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Agent-Token': token },
    body: JSON.stringify({ skills }),
    signal: AbortSignal.timeout(6500)
  });
  if (!response.ok) throw new Error(`import failed with ${response.status}`);
  const result = await response.json().catch(() => ({}));
  let refresh = false;
  if (result.bases || result.conflicts) {
    const ack = await withSkillLock(dir, fsImpl, () => {
      for (const base of result.bases || []) {
        const sent = skills.find(s => s.name === base.name);
        const manifest = readManifest(dir, fsImpl);
        const current = manifest.bases[base.name];
        // A pull may have refreshed the same folder while this import was in flight.
        if (!sent || manifest.skills.includes(base.name) ||
            (current?.id === base.id && current.version > base.version)) continue;
        const recovered = sent.baseVersion === 0 && !base.sessionCreated && result.unchanged.includes(base.name);
        recordBase(dir, base, hashPayload(sent), recovered, fsImpl);
        refresh ||= recovered;
      }
      for (const [name, notice] of Object.entries(result.conflicts || {})) {
        const skill = skills.find(s => s.name === name);
        if (!skill) continue;
        const manifest = readManifest(dir, fsImpl);
        if (manifest.skills.includes(name)) continue;
        manifest.bases[name] = { ...manifest.bases[name], notice, heldHash: hashPayload(skill) };
        writeManifest(dir, manifest, fsImpl);
      }
    }, Math.max(0, Math.min(1500, deadline - Date.now())));
    if (ack?.skippedReason) throw new Error('Skills are syncing, will retry the acknowledgement on the next scan.');
  }
  if (refresh) await pullSkills(env, deps);
  return { sent: skills.length, result };
}

module.exports = { collectLocalSkills, extractDescription, syncUp };

if (require.main === module) {
  syncUp().then(({ sent, result }) => {
    if (!sent) {
      console.log('[skills] No local skills to report.');
      return;
    }
    for (const notice of Object.values(result?.conflicts || {})) console.warn(notice);
    for (const base of result?.bases || []) {
      const notice = undoNotice(base.name, base);
      if (notice) console.warn(notice);
    }
    const summary = result
      ? ` (created: ${(result.created || []).length}, updated: ${(result.updated || []).length}, ` +
        `unchanged: ${(result.unchanged || []).length}, skipped: ${(result.skipped || []).length})`
      : '';
    console.log(`[skills] Reported ${sent} local skill(s) to the hub${summary}.`);
  }).catch((error) => {
    console.error(`[skills] Upward sync failed: ${error.message}`);
    process.exitCode = 1;
  });
}
