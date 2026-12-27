'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const YAML = require('yaml');
const gitIdentity = require('../../common/git-identity');

const bashPath = process.platform === 'win32'
  ? 'C:\\Program Files\\Git\\bin\\bash.exe'
  : 'bash';
const scriptPath = path.join(__dirname, '..', '..', 'common', 'setup-cli-auth.sh');

function toBashPath(windowsPath) {
  if (process.platform !== 'win32') return windowsPath;
  return windowsPath.replace(/^([A-Za-z]):\\/, (_, drive) => `/${drive.toLowerCase()}/`).replace(/\\/g, '/');
}

function runScript(credentials) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-auth-'));
  if (credentials !== null) {
    fs.writeFileSync(path.join(home, '.git-credentials'), credentials);
  }
  const result = spawnSync(bashPath, [toBashPath(scriptPath)], {
    env: { ...process.env, HOME: toBashPath(home) },
    encoding: 'utf8'
  });
  return { home, result };
}

function readIfExists(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

test('writes gh hosts.yml for GitHub-style credentials', () => {
  const { home, result } = runScript('https://x-access-token:gho_abc123@github.com\n');
  assert.equal(result.status, 0, result.stderr);

  const hosts = readIfExists(path.join(home, '.config', 'gh', 'hosts.yml'));
  assert.ok(hosts, 'hosts.yml missing');
  assert.match(hosts, /^github\.com:/m);
  assert.match(hosts, /oauth_token: gho_abc123/);
  assert.match(hosts, /git_protocol: https/);
  assert.equal(readIfExists(path.join(home, '.config', 'glab-cli', 'config.yml')), null);
});

test('writes glab config.yml for GitLab-style credentials', () => {
  const { home, result } = runScript('https://oauth2:glpat-xyz@gitlab.example.com\n');
  assert.equal(result.status, 0, result.stderr);

  const config = readIfExists(path.join(home, '.config', 'glab-cli', 'config.yml'));
  assert.ok(config, 'config.yml missing');
  assert.match(config, /^hosts:/m);
  assert.match(config, /gitlab\.example\.com:/);
  assert.match(config, /token: glpat-xyz/);
  assert.equal(readIfExists(path.join(home, '.config', 'gh', 'hosts.yml')), null);
});

test('handles multiple hosts of both kinds', () => {
  const { home, result } = runScript([
    'https://x-access-token:gho_one@github.com',
    'https://x-access-token:ghe_two@github.corp.example',
    'https://oauth2:glpat-three@gitlab.com',
    ''
  ].join('\n'));
  assert.equal(result.status, 0, result.stderr);

  const hosts = readIfExists(path.join(home, '.config', 'gh', 'hosts.yml'));
  assert.match(hosts, /github\.com:/);
  assert.match(hosts, /github\.corp\.example:/);
  assert.match(hosts, /oauth_token: gho_one/);
  assert.match(hosts, /oauth_token: ghe_two/);

  const config = readIfExists(path.join(home, '.config', 'glab-cli', 'config.yml'));
  assert.match(config, /gitlab\.com:/);
  assert.match(config, /token: glpat-three/);
});

// A PAT list can hold two GitLab hosts (a company instance and the public one). glab keeps one
// entry per host and picks the host from the git remote; outside a repository it falls back to
// the top-level `host:` key, which must therefore name a stored host rather than the default
// public instance.
test('writes one glab host entry per GitLab host and defaults glab to the first', () => {
  const { home, result } = runScript([
    'https://oauth2:glpat-work@gitlab.example.com',
    'https://oauth2:glpat-personal@gitlab.com',
    ''
  ].join('\n'));
  assert.equal(result.status, 0, result.stderr);

  const config = readIfExists(path.join(home, '.config', 'glab-cli', 'config.yml'));
  assert.ok(config, 'config.yml missing');
  assert.match(config, /^host: gitlab\.example\.com$/m);
  assert.equal(config.match(/^host:/gm).length, 1, 'top-level host written once');
  assert.match(config, /^    gitlab\.example\.com:\n        token: glpat-work$/m);
  assert.match(config, /^    gitlab\.com:\n        token: glpat-personal$/m);
  assert.equal(config.match(/^        token: /gm).length, 2);
});

test('writes one gh host entry per GitHub host', () => {
  const { home, result } = runScript([
    'https://x-access-token:ghp_public@github.com',
    'https://x-access-token:ghp_ent@github.your-org.example',
    ''
  ].join('\n'));
  assert.equal(result.status, 0, result.stderr);

  const hosts = readIfExists(path.join(home, '.config', 'gh', 'hosts.yml'));
  assert.ok(hosts, 'hosts.yml missing');
  assert.match(hosts, /^github\.com:\n    oauth_token: ghp_public$/m);
  assert.match(hosts, /^github\.your-org\.example:\n    oauth_token: ghp_ent$/m);
});

test('percent-decodes escaped tokens', () => {
  const { home, result } = runScript('https://oauth2:glpat%2Dabc%3Ddef@gitlab.com\n');
  assert.equal(result.status, 0, result.stderr);

  const config = readIfExists(path.join(home, '.config', 'glab-cli', 'config.yml'));
  assert.match(config, /token: glpat-abc=def/);
});

test('ignores malformed lines and unknown credential users', () => {
  const { home, result } = runScript([
    'not-a-url',
    'https://nouserinfo.example.com',
    'https://someone:tok@bitbucket.example.com',
    ''
  ].join('\n'));
  assert.equal(result.status, 0, result.stderr);

  assert.equal(readIfExists(path.join(home, '.config', 'gh', 'hosts.yml')), null);
  assert.equal(readIfExists(path.join(home, '.config', 'glab-cli', 'config.yml')), null);
});

test('exits cleanly when no credential store exists', () => {
  const { result } = runScript(null);
  assert.equal(result.status, 0, result.stderr);
});

// Parsing with unique keys catches duplicate hosts even when a CLI silently uses the first.
function configFor(home, cli, file) {
  return YAML.parse(fs.readFileSync(path.join(home, '.config', cli, file), 'utf8'), { uniqueKeys: true });
}

test('glab keeps the first credential and marks only unprefixed tokens as OAuth', t => {
  const { home, result } = runScript([
    'https://oauth2:access-token@git.example.com',
    'https://oauth2:glpat-fallback@git.example.com',
    'https://oauth2:glpat-personal@pat.example.com',
    'https://oauth2:gldt-deploy@deploy.example.com',
    'https://oauth2:glcbt-job@job.example.com',
    ''
  ].join('\n'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  assert.equal(result.status, 0, result.stderr);
  const { hosts } = configFor(home, 'glab-cli', 'config.yml');
  assert.deepEqual(Object.keys(hosts).sort(), ['deploy.example.com', 'git.example.com', 'job.example.com', 'pat.example.com']);
  assert.equal(hosts['git.example.com'].token, 'access-token');
  assert.equal(hosts['git.example.com'].is_oauth2, 'true');
  for (const host of ['pat.example.com', 'deploy.example.com', 'job.example.com']) {
    assert.ok(!Object.hasOwn(hosts[host], 'is_oauth2'), host);
  }
});

test('both CLIs follow the first store line per host through a live refresh', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-refresh-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const token of ['original', 'refreshed']) {
    const credentials = [
      `https://oauth2:${token}@git.example.com`,
      'https://oauth2:glpat-fallback@git.example.com',
      `https://x-access-token:gho_${token}@code.example.com`,
      'https://x-access-token:ghp_fallback@code.example.com'
    ].join('\n');
    await gitIdentity.install({ home, credentials }, { setupCliAuth: scriptPath });
    const { hosts } = configFor(home, 'glab-cli', 'config.yml');
    assert.deepEqual(Object.keys(hosts), ['git.example.com']);
    assert.equal(hosts['git.example.com'].token, token);
    assert.equal(hosts['git.example.com'].is_oauth2, 'true');
    const gh = configFor(home, 'gh', 'hosts.yml');
    assert.deepEqual(Object.keys(gh), ['code.example.com']);
    assert.equal(gh['code.example.com'].oauth_token, `gho_${token}`);
    assert.equal(gh['code.example.com'].users['x-access-token'].oauth_token, `gho_${token}`);
  }
});

test('gt follows successful logins across host changes without leaking tokens or losing preferences', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-gt-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.config', 'gitea-cli');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.yml'), 'editor: vi\n');
  // Like gt 2.0, login only sets the default when it is absent. Emit even
  // the token on stderr to catch accidental forwarding of CLI diagnostics.
  fs.writeFileSync(path.join(home, 'gt'), `#!/usr/bin/env bash
set -eu
cd "$HOME/.config/gitea-cli"
case "$1 $2" in
  'auth login')
    test "$3" = --host && test "$5" = --with-token || exit 1
    read -r token
    echo "$token" >&2
    echo "$4" >> calls
    test "$token" != rejected-secret || exit 1
    mkdir -p credentials
    echo "$token" >> credentials/test
    echo "$4" >> hosts.yml
    grep -q '^default_host:' config.yml || echo "default_host: $4" >> config.yml ;;
  'config set')
    test "$3" = default_host
    grep -v '^default_host:' config.yml > next
    if [ -n "$4" ]; then echo "default_host: $4" >> next; fi
    mv next config.yml ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  async function install(lines) {
    let output = '';
    function run(command, args, options) {
      if (command === 'git') return '';
      const result = spawnSync(command, args, { ...options, encoding: 'utf8',
        env: { ...options.env, PATH: `${home}${path.delimiter}${process.env.PATH}` } });
      output += result.stdout + result.stderr;
      if (result.status !== 0) throw new Error(`unexpected exit from ${command}: ${result.stderr}`);
      return result.stdout;
    }
    await gitIdentity.install({ home, credentials: lines.join('\n') }, { setupCliAuth: scriptPath, run });
    assert.doesNotMatch(output, /-secret/);
    assert.equal(configFor(home, 'gitea-cli', 'config.yml').editor, 'vi');
    return output;
  }
  await install(['https://forgejo:first-secret@git.example.com:8443', 'https://forgejo:other-secret@git.example.com:8443']);
  assert.equal(readIfExists(path.join(dir, 'calls')), 'https://git.example.com:8443\n');
  assert.equal(readIfExists(path.join(dir, 'credentials/test')), 'first-secret\n');
  await install([]);
  for (const name of ['hosts.yml', 'credentials']) assert.equal(fs.existsSync(path.join(dir, name)), false);
  const log = await install(['https://forgejo:rejected-secret@git.example.com:8443',
    'https://forgejo:next-secret@git.example.com:9443', 'https://forgejo:last-secret@code.example.com']);
  assert.match(log, /gt could not authenticate/);
  assert.equal(configFor(home, 'gitea-cli', 'config.yml').default_host, 'https://git.example.com:9443');
  await install(['https://forgejo:last-secret@code.example.com']);
  assert.equal(configFor(home, 'gitea-cli', 'config.yml').default_host, 'https://code.example.com');
  await install(['https://forgejo:rejected-secret@code.example.com']);
  assert.equal(fs.existsSync(path.join(dir, 'credentials')), false);
});
