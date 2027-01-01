'use strict';

// Materializes the hub-managed skill library into ~/.claude/skills: once at pod start (from the
// entrypoint) and then periodically while the session runs (from the session agent), so a skill
// saved by another session appears without a restart. See docs/skill-library-sync.md for which
// agent CLI reads the directory when.
//
// A manifest file tracks which skill directories the hub manages, so removed or unshared skills
// disappear while skills the user created inside the session are never touched. It also keeps a
// hash of what was written per skill: a managed directory whose content no longer matches was
// edited locally, and is kept rather than overwritten by the next pull.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MANIFEST = '.agenthub-managed.json';
const NAME_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const MAX_NAME = 64;
const MAX_CONTENT = 200_000;
const MAX_FILES = 20;
// Mirrors the backend rules: relative, shallow, safe segments, no dot-segments.
const FILE_SEGMENT_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
// Next to the skills directory, not inside it: every agent CLI scans the skills directory for
// */SKILL.md, and a half-written copy there would show up as a second skill of the same name.
// The same filesystem, so the final step is a rename.
const STAGING = '.agenthub-skills-staging';
const LOCK = '.agenthub-skills-sync.lock';
const LOCK_STALE_MS = 120_000;
const MAX_HASH_DEPTH = 4;
const MAX_HASH_FILES = 200;
const MAX_COPIES = 64;

function safeFilePath(candidate) {
  if (typeof candidate !== 'string' || !candidate || candidate.length > 200) return null;
  const value = candidate.replace(/\\/g, '/');
  if (value.toUpperCase() === 'SKILL.MD') return null;
  const segments = value.split('/');
  if (segments.length > 3) return null;
  for (const segment of segments) {
    if (!FILE_SEGMENT_RE.test(segment)) return null;
  }
  return value;
}

function readManifest(skillsDir, fsImpl = fs) {
  let parsed;
  try {
    parsed = JSON.parse(fsImpl.readFileSync(path.join(skillsDir, MANIFEST), 'utf8'));
  } catch {
    return { skills: [], hashes: {}, bases: {}, copies: [], generation: 0, exists: false };
  }
  const skills = Array.isArray(parsed.skills) ? parsed.skills.filter((n) => typeof n === 'string') : [];
  const hashes = parsed.hashes && typeof parsed.hashes === 'object' ? parsed.hashes : {};
  return {
    skills,
    hashes,
    copies: Array.isArray(parsed.copies) ? parsed.copies.slice(-MAX_COPIES) : [],
    bases: parsed.bases && typeof parsed.bases === 'object' ? parsed.bases : {},
    generation: Number.isSafeInteger(parsed.generation) ? parsed.generation : 0,
    exists: true
  };
}

// Keep provenance out of the bundle itself. A directory can be reached through
// several symlinks, and a new directory can later occupy the same path.
function existingCopy(copy, fsImpl = fs) {
  try {
    const stat = fsImpl.statSync(copy.dir);
    return stat.isDirectory() && stat.dev === copy.dev && stat.ino === copy.ino;
  } catch {
    return false;
  }
}

function copyBase(root, source, name) {
  const resolved = fs.realpathSync(source);
  const library = fs.realpathSync(root);
  const manifest = readManifest(root);
  // A single nested helper belongs to the nearest downloaded folder,
  // even when a different version was just opened for comparison.
  let dir = fs.statSync(resolved).isDirectory() ? resolved : path.dirname(resolved);
  while (true) {
    const parent = path.dirname(dir);
    if (parent === library && path.basename(dir) === name) return manifest.bases[name];
    const copy = manifest.copies.find(item => item?.dir === dir && existingCopy(item));
    if (copy) return copy.name === name ? copy : undefined;
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function recordCopy(root, dir, skill, hash) {
  fs.mkdirSync(root, { recursive: true });
  const manifest = readManifest(root);
  const resolved = fs.realpathSync(dir);
  const { dev, ino } = fs.statSync(resolved);
  const { name, id, version } = skill;
  manifest.copies = manifest.copies.filter(copy => copy?.dir !== resolved && existingCopy(copy))
    .slice(1 - MAX_COPIES);
  manifest.copies.push({ dir: resolved, dev, ino, name, id, version, hash });
  writeManifest(root, manifest, fs);
}

/** One hash over SKILL.md and every file, so the library's copy and the local one compare. */
function hashEntries(entries) {
  const hash = crypto.createHash('sha256');
  for (const [file, content] of [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    hash.update(file).update('\0').update(content).update('\0');
  }
  return hash.digest('hex');
}

function hashPayload(skill) {
  return hashEntries([['SKILL.md', skill.content], ...skill.files.map((f) => [f.path, f.content])]);
}

/** Hash of a skill directory as it is on disk now; null when it is missing or empty. */
function hashDirectory(dir, fsImpl = fs, requireComplete = false) {
  const entries = [];
  const walk = (current, prefix, depth) => {
    if (depth > MAX_HASH_DEPTH || entries.length > MAX_HASH_FILES) {
      if (requireComplete) throw new Error('incomplete skill directory');
      return;
    }
    const children = fsImpl.readdirSync(current, { withFileTypes: true });
    if (requireComplete && !children.length) throw new Error('empty local directory');
    for (const entry of children) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full, relative, depth + 1);
      else if (entry.isFile()) {
        if (requireComplete && (entries.length > MAX_FILES || fsImpl.statSync(full).size > MAX_CONTENT))
          throw new Error('extra local data');
        entries.push([relative, fsImpl.readFileSync(full)]);
      } else if (requireComplete) throw new Error('untracked local entry');
    }
  };
  try {
    if (requireComplete && !fsImpl.lstatSync(dir).isDirectory()) return null;
    walk(dir, '', 1);
  } catch {
    return null;
  }
  return entries.length ? hashEntries(entries) : null;
}

function validSkills(payload, result) {
  const skills = (payload && Array.isArray(payload.skills)) ? payload.skills : [];
  const valid = new Map();
  for (const skill of skills) {
    const name = skill && typeof skill.name === 'string' ? skill.name : '';
    const content = skill && typeof skill.content === 'string' ? skill.content : '';
    if (!NAME_RE.test(name) || name.length > MAX_NAME || !content || content.length > MAX_CONTENT) {
      result.skipped.push(name || '(invalid)');
      continue;
    }
    const files = [];
    for (const file of Array.isArray(skill.files) ? skill.files.slice(0, MAX_FILES) : []) {
      const safePath = file ? safeFilePath(file.path) : null;
      if (!safePath || typeof file.content !== 'string' || file.content.length > MAX_CONTENT) continue;
      files.push({ path: safePath, content: file.content });
    }
    if (!valid.has(name)) valid.set(name, { content, files, id: skill.id, version: skill.version });
  }
  return valid;
}

/**
 * Builds the skill in the staging directory and swaps it in with renames, so an agent CLI that
 * rescans while this runs sees the old directory or the new one, never a half-written one.
 */
function writeSkill(skillsDir, name, skill, fsImpl) {
  const staging = path.join(path.dirname(skillsDir), STAGING);
  const suffix = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const fresh = path.join(staging, `${name}.new-${suffix}`);
  const old = path.join(staging, `${name}.old-${suffix}`);
  fsImpl.mkdirSync(fresh, { recursive: true });
  fsImpl.writeFileSync(path.join(fresh, 'SKILL.md'), skill.content);
  for (const file of skill.files) {
    const target = path.join(fresh, file.path);
    fsImpl.mkdirSync(path.dirname(target), { recursive: true });
    fsImpl.writeFileSync(target, file.content);
  }
  const dir = path.join(skillsDir, name);
  const existed = fsImpl.existsSync(dir);
  if (existed) fsImpl.renameSync(dir, old);
  fsImpl.renameSync(fresh, dir);
  if (existed) fsImpl.rmSync(old, { recursive: true, force: true });
}

function writeManifest(skillsDir, manifest, fsImpl) {
  const staging = path.join(path.dirname(skillsDir), STAGING);
  fsImpl.mkdirSync(staging, { recursive: true });
  const temp = path.join(staging, `${MANIFEST}.${process.pid}`);
  const { skills, hashes, bases, copies, generation } = manifest;
  fsImpl.writeFileSync(temp, JSON.stringify({ skills, hashes, bases, copies, generation }, null, 2));
  fsImpl.renameSync(temp, path.join(skillsDir, MANIFEST));
}

/**
 * Brings skillsDir in line with the library payload.
 *
 * result.kept lists managed skills that were edited locally: neither overwritten nor removed,
 * because a pull that silently replaced an edit the agent made a minute ago would lose work. They
 * stay managed (so the upward sync does not import them as new skills) until the library's
 * version matches the local one again, which is what upload_skill of the edit produces.
 */
function materializeSkills(payload, skillsDir, deps = {}) {
  const fsImpl = deps.fs || fs;
  const before = readManifest(skillsDir, fsImpl);
  const result = { written: [], removed: [], skipped: [], kept: [], unchanged: [] };

  fsImpl.mkdirSync(skillsDir, { recursive: true });
  const valid = validSkills(payload, result);
  const managed = [];
  const hashes = {};
  const bases = { ...before.bases };
  for (const name of Object.keys(bases)) {
    if (!before.skills.includes(name) && (!NAME_RE.test(name) || !fsImpl.existsSync(path.join(skillsDir, name))))
      delete bases[name];
  }

  // Locally edited means: we recorded what we wrote, and the directory no longer matches it.
  // A manifest from before hashes were recorded has none, and is treated as unedited.
  const editedLocally = (name, localHash) =>
    typeof before.hashes[name] === 'string' && localHash !== null && localHash !== before.hashes[name];

  for (const name of before.skills) {
    if (valid.has(name) || !NAME_RE.test(name)) continue;
    const dir = path.join(skillsDir, name);
    if (editedLocally(name, hashDirectory(dir, fsImpl))) {
      managed.push(name);
      hashes[name] = before.hashes[name];
      bases[name] = { ...before.bases[name], notice: conflictNotice(name) };
      result.kept.push(name);
      continue;
    }
    fsImpl.rmSync(dir, { recursive: true, force: true });
    delete bases[name];
    result.removed.push(name);
  }

  for (const [name, skill] of valid) {
    const dir = path.join(skillsDir, name);
    const wasManaged = before.skills.includes(name);
    const base = before.bases[name];
    // Only the exact acknowledged bytes of a session-created skill may
    // refresh. Keep it outside the managed set so future edits still sync up.
    if (!wasManaged && fsImpl.existsSync(dir)) {
      if (base?.syncedHash && !base.heldHash && base.id === skill.id && skill.version > base.version &&
          hashDirectory(dir, fsImpl, true) === base.syncedHash) {
        const wanted = hashPayload(skill);
        if (wanted !== base.syncedHash) {
          writeSkill(skillsDir, name, skill, fsImpl);
          result.written.push(name);
        } else {
          result.unchanged.push(name);
        }
        bases[name] = { id: skill.id, version: skill.version, syncedHash: wanted };
        continue;
      }
      // Reconsider held content if the library moved while it was local.
      if (base?.heldHash && (base.id !== skill.id || base.version !== skill.version)) {
        bases[name] = { ...base };
        delete bases[name].heldHash;
        delete bases[name].earlierVersion;
      }
      result.skipped.push(name);
      continue;
    }
    const wanted = hashPayload(skill);
    const localHash = wasManaged ? hashDirectory(dir, fsImpl) : null;
    managed.push(name);
    if (skill.id && skill.version) bases[name] = { id: skill.id, version: skill.version };
    if (localHash === wanted) {
      hashes[name] = wanted;
      result.unchanged.push(name);
      continue;
    }
    if (wasManaged && editedLocally(name, localHash)) {
      // A newer pull is not the base of an edit already on disk.
      bases[name] = { ...base };
      if (skill.version && (base?.id !== skill.id || base.version !== skill.version))
        bases[name].notice = conflictNotice(name, skill.version);
      hashes[name] = before.hashes[name];
      result.kept.push(name);
      continue;
    }
    writeSkill(skillsDir, name, skill, fsImpl);
    hashes[name] = wanted;
    result.written.push(name);
  }

  const changed = result.written.length > 0 || result.removed.length > 0;
  const manifest = {
    skills: managed.sort(),
    hashes,
    bases,
    copies: before.copies.filter(copy => existingCopy(copy, fsImpl)),
    // Bumped only when a directory changed, so a reader (OpenCode's refresher) can tell a pull
    // that found something from one that did not.
    generation: before.generation + (changed ? 1 : 0)
  };
  const previous = { skills: before.skills, hashes: before.hashes, bases: before.bases, copies: before.copies, generation: before.generation };
  if (changed || !before.exists || JSON.stringify(manifest) !== JSON.stringify(previous)) {
    writeManifest(skillsDir, manifest, fsImpl);
  }
  result.generation = manifest.generation;
  return result;
}

function skillsDirFor(env) {
  return env.HOME ? path.join(env.HOME, '.claude', 'skills') : null;
}

/**
 * One pull from the hub. Two pulls never run at once (the entrypoint's and the session agent's
 * first tick can overlap), because both would stage and rename the same directories.
 */
async function pullSkills(env = process.env, deps = {}) {
  const fsImpl = deps.fs || fs;
  const fetchImpl = deps.fetch || fetch;
  const skillsDir = deps.skillsDir || skillsDirFor(env);
  const callback = env.AGENTHUB_CALLBACK_URL;
  const token = env.AGENTHUB_CALLBACK_TOKEN;
  if (!skillsDir || !callback || !token) return { skippedReason: 'not configured' };

  return withSkillLock(skillsDir, fsImpl, async () => {
    // Whatever is in staging was left by a pull that died mid-write (pod killed, archived and
    // restored with the state); under the lock nothing else can be using it.
    fsImpl.rmSync(path.join(path.dirname(skillsDir), STAGING), { recursive: true, force: true });
    const headers = { 'X-Agent-Token': token };
    // The tag comes from the caller's memory, not from a file next to the skills: it is only
    // valid for the process that wrote the directories it describes. A restarted process (or the
    // entrypoint's one-off pull) therefore starts with a full download, which also repairs a
    // directory that changed while no pull was running. Only when the directory still exists: a
    // deleted skills dir would otherwise be answered 304 forever and never come back.
    if (deps.etag && fsImpl.existsSync(skillsDir)) headers['If-None-Match'] = deps.etag;
    const response = await fetchImpl(`${callback}/skills`, {
      headers,
      signal: AbortSignal.timeout(deps.timeoutMs || 15_000)
    });
    if (response.status === 304) return { notModified: true, etag: deps.etag };
    if (!response.ok) throw new Error(`skills request failed with ${response.status}`);
    const payload = await response.json();
    const result = materializeSkills(payload, skillsDir, { fs: fsImpl });
    result.etag = response.headers.get('etag') || null;
    return result;
  });
}

// Pull, get_skill and import acknowledgements all update the same manifest.
async function withSkillLock(skillsDir, fsImpl, action, waitMs = 0) {
  const lock = path.join(path.dirname(skillsDir), LOCK);
  fsImpl.mkdirSync(path.dirname(skillsDir), { recursive: true });
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      fsImpl.mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        if (Date.now() - fsImpl.statSync(lock).mtimeMs > LOCK_STALE_MS) {
          fsImpl.rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch (statError) {
        if (statError.code !== 'ENOENT') throw statError;
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { skippedReason: 'another pull is running' };
      await new Promise(resolve => setTimeout(resolve, Math.min(50, remaining)));
    }
  }
  try {
    return await action();
  } finally {
    fsImpl.rmSync(lock, { recursive: true, force: true });
  }
}

function undoNotice(name, base) {
  if (!NAME_RE.test(name) || !Number.isSafeInteger(base?.earlierVersion) ||
      !Number.isSafeInteger(base.version)) return null;
  return `Skill '${name}' matches v${base.earlierVersion} and the library is still at v${base.version}, so use upload_skill to publish this undo.`;
}

function conflictNotice(name, version) {
  if (!Number.isSafeInteger(version))
    return `Skill '${name}' is no longer in this library, so keep your edit and upload it under a new name.`;
  return `Skill '${name}' is now v${version}, so use get_skill in another directory to compare before uploading.`;
}

// Session-created folders stay eligible for upward sync. A recovered historical
// copy instead joins the managed set so the next pull can safely refresh it.
function recordBase(skillsDir, skill, hash, managed, fsImpl = fs) {
  const manifest = readManifest(skillsDir, fsImpl);
  const { name, id, version } = skill;
  manifest.bases[name] = managed ? { id, version } : { id, version, syncedHash: hash };
  if (undoNotice(name, skill))
    manifest.bases[name] = { id, version, earlierVersion: skill.earlierVersion, heldHash: hash };
  if (managed) {
    if (!manifest.skills.includes(name)) manifest.skills.push(name);
    manifest.hashes[name] = hash;
    manifest.generation++;
  }
  writeManifest(skillsDir, manifest, fsImpl);
}

/**
 * Points ~/.agents/skills at ~/.claude/skills. Codex, Cursor and OpenClaw read ~/.agents/skills
 * and not ~/.claude/skills (verified per CLI, see docs/skill-library-sync.md); a link instead of
 * a second copy keeps one directory to sync, one manifest and one place for the upward sync to
 * find skills the agent created — whichever of the two paths it wrote them through.
 */
function linkAgentsSkills(home, deps = {}) {
  const fsImpl = deps.fs || fs;
  const link = path.join(home, '.agents', 'skills');
  const target = path.join('..', '.claude', 'skills');
  fsImpl.mkdirSync(path.join(home, '.claude', 'skills'), { recursive: true });
  let stat = null;
  try { stat = fsImpl.lstatSync(link); } catch { /* absent */ }
  if (stat && stat.isSymbolicLink()) {
    if (fsImpl.readlinkSync(link) === target) return 'linked';
    fsImpl.unlinkSync(link);
  } else if (stat) {
    // Somebody's own directory (restored state, a custom image). Replacing it would delete their
    // skills; leaving it means this agent sees those instead of the library.
    return 'kept-existing';
  }
  fsImpl.mkdirSync(path.dirname(link), { recursive: true });
  fsImpl.symlinkSync(target, link);
  return 'linked';
}

function summary(result) {
  if (result.notModified) return 'unchanged';
  if (result.skippedReason) return `skipped (${result.skippedReason})`;
  return `${result.written.length} written, ${result.removed.length} removed, ` +
    `${result.skipped.length} skipped, ${result.kept.length} kept with local edits` +
    (result.kept.length ? ` (${result.kept.join(', ')})` : '');
}

module.exports = {
  materializeSkills, pullSkills, linkAgentsSkills, summary, hashDirectory, readManifest,
  withSkillLock, recordBase, copyBase, recordCopy, writeManifest, hashPayload, skillsDirFor, conflictNotice, undoNotice,
  MANIFEST, NAME_RE, MAX_CONTENT, MAX_FILES, safeFilePath
};

if (require.main === module) {
  const args = process.argv.slice(2);
  const home = process.env.HOME;
  if (!home) {
    console.error('[skills] HOME is not set.');
    process.exit(1);
  }
  if (args.includes('--link-agents')) {
    try {
      console.log(linkAgentsSkills(home) === 'linked'
        ? '[skills] ~/.agents/skills points at ~/.claude/skills.'
        : '[skills] WARN: ~/.agents/skills is a directory of its own; library skills are not visible there.');
    } catch (error) {
      console.error(`[skills] Could not link ~/.agents/skills: ${error.message}`);
      process.exitCode = 1;
    }
  }
  if (args.includes('--pull')) {
    pullSkills().then((result) => {
      console.log(`[skills] ${summary(result)}.`);
    }).catch((error) => {
      console.error(`[skills] Pull failed: ${error.message}`);
      process.exitCode = 1;
    });
  } else if (!args.includes('--link-agents')) {
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { raw += chunk; });
    process.stdin.on('end', () => {
      let payload;
      try {
        payload = JSON.parse(raw || '{}');
      } catch (error) {
        console.error(`[skills] Invalid payload: ${error.message}`);
        process.exit(1);
      }
      console.log(`[skills] ${summary(materializeSkills(payload, skillsDirFor(process.env)))}.`);
    });
  }
}
