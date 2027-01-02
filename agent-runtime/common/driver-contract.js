'use strict';

const path = require('node:path');

const REQUIRED = ['name', 'stateDir', 'authFilename', 'attachmentCapabilities', 'buildCommand', 'isResumeCommand',
  'isMissingResume', 'prepare'];
const SAFE_RELATIVE_NAME = /^(?!\.{1,2}$)[A-Za-z0-9._][A-Za-z0-9._-]*$/;
// Optional tar --exclude paths under HOME: relative, no .., may include * globs.
const SAFE_STATE_EXCLUDE = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._*][A-Za-z0-9._*/-]*$/;

// prepare(env) may scrub values from the long-lived parent environment and return
// { childEnv: { ... } } with values merged only into the provider agent PTY. The
// common shell terminal always receives the scrubbed parent environment.

function isSafeStateExclude(value) {
  return typeof value === 'string' && SAFE_STATE_EXCLUDE.test(value) &&
    !value.includes('\\') && !/(^|\/)\.\.?(\/|$)/.test(value);
}

function validateDriver(driver) {
  if (!driver || typeof driver !== 'object') throw new Error('Agent driver must export an object');
  for (const key of REQUIRED) {
    const missing = key === 'stateDir' || key === 'authFilename' ? driver[key] == null : !driver[key];
    if (missing) {
      throw new Error('Agent driver missing ' + key);
    }
  }
  for (const key of ['buildCommand', 'isResumeCommand', 'isMissingResume', 'prepare']) {
    if (typeof driver[key] !== 'function') throw new Error('Agent driver ' + key + ' must be a function');
  }
  if (driver.contextClearCommand !== undefined && !/^\/[a-z][a-z-]*$/.test(driver.contextClearCommand)) {
    throw new Error('Agent driver contextClearCommand must be a native slash command');
  }
  // Optional: findTranscript({ env, home, cwd, fs, launchedAt }) names the provider's own
  // conversation file (Claude's project JSONL, Codex's rollout) once it exists, or returns
  // null. Runtimes without a readable native transcript simply leave it out.
  // Optional: inputReadyScreen(rows) is true once the rendered screen shows the CLI's input box.
  // Only for a CLI that drops keys typed before it has drawn: the session agent then reports the
  // CLI ready (the Workspace's starting state ends) at that screen instead of at the spawn.
  if (driver.inputReadyScreen !== undefined && typeof driver.inputReadyScreen !== 'function') {
    throw new Error('Agent driver inputReadyScreen must be a function');
  }
  if (driver.providerSwitchExitKeys !== undefined && (!Array.isArray(driver.providerSwitchExitKeys) ||
      !driver.providerSwitchExitKeys.length || driver.providerSwitchExitKeys.some(value => typeof value !== 'string' || !value.length || value.length > 32)))
    throw new Error('Agent driver providerSwitchExitKeys must be bounded native quit keys');
  if (driver.findTranscript !== undefined && typeof driver.findTranscript !== 'function') {
    throw new Error('Agent driver findTranscript must be a function');
  }
  // Optional: readUsage({ env, home, fs }) returns the session's cumulative token usage read from
  // the CLI's own files (common/usage.js), or null. Claude reports through OpenTelemetry instead.
  if (driver.readUsage !== undefined && typeof driver.readUsage !== 'function') {
    throw new Error('Agent driver readUsage must be a function');
  }
  // Optional: terminalAttachmentPath(file, { env, home, fs }) returns the path a materialized
  // attachment is pasted into the CLI as, for a CLI that reads images only from its own
  // directories. Without it the materialized path itself is pasted.
  if (driver.terminalAttachmentPath !== undefined && typeof driver.terminalAttachmentPath !== 'function') {
    throw new Error('Agent driver terminalAttachmentPath must be a function');
  }
  // Optional: the pinned CLI's slash commands as { cli, builtins: [{ name, description? }],
  // sources?: fn } for the Workspace composer's completion (common/slash-commands.js).
  if (driver.slashCommands !== undefined && (!driver.slashCommands || !Array.isArray(driver.slashCommands.builtins) ||
      (driver.slashCommands.sources !== undefined && typeof driver.slashCommands.sources !== 'function'))) {
    throw new Error('Agent driver slashCommands must be { builtins: [], sources?: function }');
  }
  // Optional: { probe(ctx) } asking the pinned CLI for the account's models (#461,
  // common/model-catalog.js). Without it only a custom endpoint is probed.
  if (driver.modelCatalog !== undefined && (!driver.modelCatalog || typeof driver.modelCatalog.probe !== 'function')) {
    throw new Error('Agent driver modelCatalog must be { probe: function }');
  }
  // Optional hooks for swapping the provider login of a running session; a driver without them
  // gets the common behaviour (file under HOME/<stateDir>/<authFilename>, JSON-object check).
  for (const key of ['credentialPath', 'validCredential', 'installCredential']) {
    if (driver[key] !== undefined && typeof driver[key] !== 'function') {
      throw new Error('Agent driver ' + key + ' must be a function when present');
    }
  }
  // Optional: true when the CLI re-reads its credential file on its own, so a token the hub
  // renewed can be installed without restarting it (PUT /agenthub/credentials/refresh).
  if (driver.reloadsCredentialLive !== undefined && typeof driver.reloadsCredentialLive !== 'boolean') {
    throw new Error('Agent driver reloadsCredentialLive must be a boolean when present');
  }
  // Optional: true when the runtime's hooks report its turns to POST /agenthub/turn
  // (common/fleet-turn-hook.mjs), so plain fleet messages can wait for the turn's end instead of
  // for agent_inbox (docs/priority-messages.md).
  // Replacement admission is opt-in because readiness, archive and policy hooks must agree.
  if (driver.supportsProviderSwitch !== undefined && typeof driver.supportsProviderSwitch !== 'boolean')
    throw new Error('Agent driver supportsProviderSwitch must be a boolean');
  if (driver.checkpointNativeIdentity !== undefined && typeof driver.checkpointNativeIdentity !== 'function')
    throw new Error('Agent driver checkpointNativeIdentity must be a function');
  if (driver.nativeIdentity !== undefined && typeof driver.nativeIdentity !== 'function')
    throw new Error('Agent driver nativeIdentity must be a function');
  if (driver.turnHooks !== undefined && typeof driver.turnHooks !== 'boolean') {
    throw new Error('Agent driver turnHooks must be a boolean when present');
  }
  // Optional: the keys that stop the CLI's running turn, written one pause apart, when one Escape
  // is not enough (docs/priority-messages.md, #224). An interrupting message sends them first.
  for (const field of ['interruptKeys', 'stopKeys']) {
    const keys = driver[field];
    if (keys !== undefined && (!Array.isArray(keys) || !keys.length ||
        keys.some(key => typeof key !== 'string' || !key))) {
      throw new Error(`Agent driver ${field} must be a non-empty array of strings`);
    }
  }
  // Optional: verified native interruption input, for a CLI without an interruption hook.
  if (driver.isTurnInterrupt !== undefined && typeof driver.isTurnInterrupt !== 'function') {
    throw new Error('Agent driver isTurnInterrupt must be a function');
  }
  // Optional: an authoritative failed/aborted turn marker, for paths without a Stop hook.
  if (driver.progressScreen !== undefined && typeof driver.progressScreen !== 'function') {
    throw new Error('Agent driver progressScreen must be a function');
  }
  if (driver.failedTurnEnded !== undefined && typeof driver.failedTurnEnded !== 'function') {
    throw new Error('Agent driver failedTurnEnded must be a function');
  }
  // Optional: the CLI's own usage-limit notices as `{ pattern: RegExp, resetsAt?: fn }`
  // (common/limit-detector.js). A runtime whose CLI reports limits some other way leaves it out.
  if (driver.limitPatterns !== undefined) {
    if (!Array.isArray(driver.limitPatterns)) throw new Error('Agent driver limitPatterns must be an array');
    for (const entry of driver.limitPatterns) {
      if (!entry || !(entry.pattern instanceof RegExp) ||
          (entry.resetsAt !== undefined && typeof entry.resetsAt !== 'function')) {
        throw new Error('Agent driver limitPatterns entries must be { pattern: RegExp, resetsAt?: function }');
      }
    }
  }
  for (const key of ['stateDir', 'authFilename']) {
    if (typeof driver[key] !== 'string' || !SAFE_RELATIVE_NAME.test(driver[key])) {
      throw new Error('Agent driver ' + key + ' must be a safe single relative name');
    }
  }
  if (driver.stateExcludes !== undefined) {
    if (!Array.isArray(driver.stateExcludes)) {
      throw new Error('Agent driver stateExcludes must be an array of safe relative paths');
    }
    for (const entry of driver.stateExcludes) {
      if (!isSafeStateExclude(entry)) {
        throw new Error('Agent driver stateExcludes entries must be safe relative paths');
      }
    }
  }
  if (driver.stateStage !== undefined && !(typeof driver.stateStage === 'string' && require('node:path').isAbsolute(driver.stateStage))) {
    throw new Error('Agent driver stateStage must be the absolute path of a script');
  }
  const capabilities = driver.attachmentCapabilities;
  const capabilityNames = ['localImagePaths', 'mcpImages', 'nativeImages'];
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities) ||
      Object.keys(capabilities).sort().join(',') !== capabilityNames.join(',')) {
    throw new Error('Agent driver attachmentCapabilities must define exactly nativeImages, localImagePaths, and mcpImages');
  }
  for (const key of capabilityNames) {
    if (typeof capabilities[key] !== 'boolean') {
      throw new Error('Agent driver attachmentCapabilities values must be booleans');
    }
  }
  return driver;
}

function loadDriver(driverPath) {
  if (!driverPath) throw new Error('AGENTHUB_DRIVER is required');
  const resolved = path.isAbsolute(driverPath) ? driverPath : path.resolve(driverPath);
  return validateDriver(require(resolved));
}

module.exports = { loadDriver, validateDriver, isSafeStateExclude };
