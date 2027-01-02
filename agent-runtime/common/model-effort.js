'use strict';

const { ModelSwitchError, escapeRegExp, CONFIRM_TIMEOUT_MS, POLL_MS } = require('./model-switch');

const levels = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const up = '\x1b[A', down = '\x1b[B';
const normalize = text => text.toLowerCase().replace(/[- ]/g, '');
const fail = () => { throw new ModelSwitchError('model_switch_not_confirmed'); };

// Only the current model. A separate model switch already has its own confirmation and
// persistence, and must not be reported as failed if an effort picker later disappears.
async function switchEffort(agent, model, effort, tools, { now, wait }) {
  if (!['Claude', 'Codex'].includes(agent) || !levels.includes(effort))
    throw new ModelSwitchError('invalid_effort');
  const catalog = await tools.catalog();
  const entry = catalog.models?.find(row => row.id === model);
  if (!entry?.capabilities?.reasoningEfforts?.includes(effort))
    throw new ModelSwitchError('invalid_effort');

  const deadline = now() + CONFIRM_TIMEOUT_MS;
  async function until(read) {
    while (now() < deadline) {
      await wait(POLL_MS);
      const value = await read();
      if (value) return value;
    }
    fail();
  }
  const screen = parse => until(async () => parse((await tools.screen()).map(line => line.trim())));
  const claude = agent === 'Claude';
  const label = entry.label || model;
  const confirmation = claude
    ? new RegExp('^\\s*⎿\\s*Set model to .+ for this session only with ' + effort + ' effort\\s*$', 'i')
    : new RegExp('^\\s*• Model changed to ' + escapeRegExp(model) + ' ' + effort + ' for this session only\\s*$');
  const matches = lines => lines.filter(line => confirmation.test(line));
  const before = matches(await tools.before()).length;
  await tools.type('/model');
  if (claude) {
    const current = new RegExp('^❯\\s+\\d+\\. ' + escapeRegExp(label) + '\\s+✔');
    function read(lines) {
      if (!lines.includes('Select model') || !lines.some(line => line.includes('s to use this session only'))) return;
      if (!lines.some(line => current.test(line))) return;
      for (const line of lines) {
        const match = /^\S+ (low|medium|high|xhigh|max) effort .*to adjust/i.exec(line);
        if (match) return match[1].toLowerCase();
      }
    }
    let selected = await screen(read);
    const visited = new Set();
    while (selected !== effort) {
      if (visited.has(selected)) fail();
      visited.add(selected);
      await tools.keys(levels.indexOf(selected) < levels.indexOf(effort) ? '\x1b[C' : '\x1b[D');
      selected = await screen(lines => read(lines) !== selected && read(lines));
    }
  } else {
    await screen(lines => lines.includes('Select Model and Effort') && lines.some(line => {
      const row = /^›\s+\d+\. (.+?) \(current\)/.exec(line);
      return row && normalize(row[1]) === normalize(label);
    }));
    await tools.keys('\r');
    async function choose(advanced) {
      function read(lines) {
        if (!lines.some(line => advanced ? line === 'Advanced Reasoning'
          : normalize(line) === normalize('Select Reasoning Level for ' + label))) return;
        const rows = lines.map(line => /^(› )?(\d+)\. (Extra high|More reasoning|Low|Medium|High|Max|Ultra)\b/i.exec(line)).filter(Boolean);
        const selected = rows.find(row => row[1]);
        const target = rows.find(row => normalize(row[3]).replace('extrahigh', 'xhigh') === effort)
          || (!advanced && ['max', 'ultra'].includes(effort) && rows.find(row => row[3] === 'More reasoning'));
        const action = target?.[3] === 'More reasoning' ? 'enter select' : 's session';
        if (selected === target && !lines.some(line => line.includes(action) && line.includes('esc back'))) return;
        if (selected && target) return { index: +selected[2], target: +target[2], more: target[3] === 'More reasoning' };
      }
      let row = await screen(read);
      while (row.index !== row.target) {
        const step = Math.sign(row.target - row.index);
        await tools.keys(step > 0 ? down : up);
        row = await screen(lines => {
          const next = read(lines);
          return next?.index === row.index + step && next;
        });
      }
      return row.more;
    }
    if (await choose(false)) {
      await tools.keys('\r');
      await choose(true);
    }
  }
  // Enter writes a default. Both pickers explicitly offer s for this session alone.
  await tools.keys('s');
  return until(async () => {
    const seen = matches(await tools.lines());
    return seen.length > before && { effort, confirmation: seen.at(-1).trim() };
  });
}

module.exports = { switchEffort };
