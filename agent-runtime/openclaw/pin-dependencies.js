'use strict';

// Raises vulnerable libraries inside the globally installed OpenClaw package without moving the
// OpenClaw pin itself (docs/agent-runtime-updates.md, "OpenClaw dependency pins").
//
//   node pin-dependencies.js apply  <package dir> <dependency-pins.json>
//   (cd <package dir> && npm install --omit=dev --ignore-scripts)
//   node pin-dependencies.js verify <package dir> <dependency-pins.json>
//
// OpenClaw ships an npm-shrinkwrap.json, and npm ignores a consumer's overrides for a
// shrinkwrapped subtree. Inside the package directory the shrinkwrap is the root lockfile, so
// overrides written into the package's own package.json do apply. npm refuses an override that
// differs from a direct dependency (EOVERRIDE), so a direct dependency is raised in place and
// referenced with "$name" to reach its nested copies too.

const fs = require('node:fs');
const path = require('node:path');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function checkVersion(pkg, pins) {
  // The pins were chosen against one OpenClaw tree. Applied to another they could downgrade a
  // library or force one across an API break, so a bump has to recheck them first.
  if (pkg.version !== pins.openclaw) {
    throw new Error(`dependency-pins.json was checked against openclaw ${pins.openclaw}, `
      + `not ${pkg.version}; recheck the pins (docs/agent-runtime-updates.md)`);
  }
}

function apply(pkgDir, pins) {
  const file = path.join(pkgDir, 'package.json');
  const pkg = readJson(file);
  checkVersion(pkg, pins);
  // Check before npm flattens the tree. A later CLI may ship a newer top-level
  // reader alongside an older nested one, which a global override would downgrade.
  if (pins.pins.domutils) {
    const readers = installedCopies(pkgDir).filter(c => c.name === 'domutils');
    // The image proof can start from an image that already carries this override.
    const reapplied = pkg.overrides?.domutils === pins.pins.domutils &&
      readers.every(c => c.version === pins.pins.domutils);
    if (!readers.length || (!reapplied && readers.some(c => c.version !== '3.2.2'))) {
      throw new Error('Review or remove the domutils pin before replacing a changed dependency tree.');
    }
  }
  pkg.overrides = { ...pkg.overrides };
  for (const [name, version] of Object.entries(pins.pins)) {
    if (pkg.dependencies?.[name]) {
      pkg.dependencies[name] = version;
      pkg.overrides[name] = `$${name}`;
    } else {
      pkg.overrides[name] = version;
    }
  }
  fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n');
}

function installedCopies(dir, found = []) {
  const modules = path.join(dir, 'node_modules');
  if (!fs.existsSync(modules)) return found;
  for (const entry of fs.readdirSync(modules)) {
    if (entry.startsWith('.')) continue;
    const names = entry.startsWith('@')
      ? fs.readdirSync(path.join(modules, entry)).map((n) => `${entry}/${n}`)
      : [entry];
    for (const name of names) {
      const pkgDir = path.join(modules, name);
      const manifest = path.join(pkgDir, 'package.json');
      if (fs.existsSync(manifest)) found.push({ name, version: readJson(manifest).version, dir: pkgDir });
      installedCopies(pkgDir, found);
    }
  }
  return found;
}

// npm exits 0 when an override silently does not reach a copy (a shrinkwrapped subtree, a
// bundled dependency), so the build checks every installed copy instead of trusting npm.
function verify(pkgDir, pins) {
  checkVersion(readJson(path.join(pkgDir, 'package.json')), pins);
  const copies = installedCopies(pkgDir);
  const problems = [];
  for (const [name, version] of Object.entries(pins.pins)) {
    const matching = copies.filter((c) => c.name === name);
    if (matching.length === 0) problems.push(`${name}: not installed (stale pin)`);
    for (const c of matching) {
      if (c.version !== version) problems.push(`${name}: ${c.version} at ${c.dir}, want ${version}`);
    }
  }
  return problems;
}

if (require.main === module) {
  const [mode, pkgDir, pinsFile] = process.argv.slice(2);
  const pins = readJson(pinsFile);
  if (mode === 'apply') {
    apply(pkgDir, pins);
  } else if (mode === 'verify') {
    const problems = verify(pkgDir, pins);
    if (problems.length) {
      console.error(problems.join('\n'));
      process.exit(1);
    }
  } else {
    console.error('usage: pin-dependencies.js apply|verify <package dir> <dependency-pins.json>');
    process.exit(2);
  }
}

module.exports = { apply, verify };
