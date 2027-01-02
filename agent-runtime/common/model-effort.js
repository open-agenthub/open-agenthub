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
  // The compact picker hides its session-only hint with the keyboard up.
  if (tools.size && (tools.size.cols < 44 || tools.size.rows < 24))
    throw new ModelSwitchError('effort_screen_small');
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
  // Some pickers insert a hard newline instead of letting xterm wrap.
  const adjacent = lines => lines.flatMap((line, i) => line && lines[i + 1]
    ? [line, line + ' ' + lines[i + 1]] : [line]);
  const screen = parse => until(async () => parse((await tools.screen()).map(line => line.trim())));
  const claude = agent === 'Claude';
  const label = entry.label || model;
  const confirmation = claude
    ? new RegExp('^\\s*⎿\\s*Set model to .+ for this session only with ' + effort + ' effort\\s*$', 'i')
    : new RegExp('^\\s*• Model changed to ' + escapeRegExp(model) + ' ' + effort + ' for this session only\\s*$');
  // The CLI can also insert its own newlines. Only join consecutive
  // rows of a confirmation, never arbitrary text from the conversation.
  function matches(lines) {
    const found = [];
    for (let i = 0; i < lines.length; i++) {
      if (!/^\s*(?:⎿\s*Set model to|• Model changed to) /.test(lines[i])) continue;
      let text = lines[i].trim();
      for (let j = i; j < i + 4; j++) {
        if (confirmation.test(text)) { found.push(text); break; }
        const next = lines[j + 1]?.trim();
        if (!next || /^[⎿•❯›]/.test(next)) break;
        text += ' ' + next;
      }
    }
    return found;
  }
  const before = matches(await tools.before()).length;
  try {
    await tools.type('/model');
    if (claude) {
      // The named alias and Default can be the same model. Match the CLI's
      // resolved IDs, never a guess based on a shared prefix of two labels.
      const aliases = catalog.models.filter(row => row === entry ||
        (entry.resolvedId && row.resolvedId === entry.resolvedId && row.capabilities?.reasoningEfforts?.includes(effort)));
      const current = aliases.map(row => new RegExp('^❯\\s+\\d+\\. ' + escapeRegExp(row.label || row.id) + '\\s+✔'));
      function read(lines) {
        if (!adjacent(lines).includes('Select model') || !adjacent(lines).some(line => line.includes('s to use this session only'))) return;
        if (!lines.some((line, i) => current.some(pattern =>
            pattern.test(line) || pattern.test(line.split(/\s{2,}/)[0] + ' ' + lines[i + 1]?.split(/\s{2,}/)[0])))) return;
        for (const line of adjacent(lines)) {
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
      await screen(lines => adjacent(lines).includes('Select Model and Effort') && adjacent(lines).some(line => {
        const row = /^›\s+\d+\. (.+?) \(current\)/.exec(line);
        return row && normalize(row[1]) === normalize(label);
      }));
      await tools.keys('\r');
      async function choose(advanced) {
        function read(lines) {
          if (!adjacent(lines).some(line => advanced ? line === 'Advanced Reasoning'
            : normalize(line) === normalize('Select Reasoning Level for ' + label))) return;
          const rows = lines.map(line => /^(› )?(\d+)\. (Extra high|More reasoning|Low|Medium|High|Max|Ultra)\b/i.exec(line)).filter(Boolean);
          const selected = rows.find(row => row[1]);
          const target = rows.find(row => normalize(row[3]).replace('extrahigh', 'xhigh') === effort)
            || (!advanced && ['max', 'ultra'].includes(effort) && rows.find(row => row[3] === 'More reasoning'));
          const action = target?.[3] === 'More reasoning' ? 'enter select' : 's session';
          if (selected === target && !adjacent(lines).some(line => line.includes(action) && line.includes('esc back'))) return;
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
    return await until(async () => {
      const seen = matches(await tools.lines());
      return seen.length > before && { effort, confirmation: seen.at(-1) };
    });
  } catch (error) {
    // Escape only a picker we can still identify. Never interrupt a turn, a
    // different dialog or the replacement process after a failed switch.
    await closePicker(claude, tools, wait);
    throw error;
  }
}

async function closePicker(claude, tools, wait) {
  const seen = new Set();
  for (;;) {
    const lines = (await tools.screen()).map(line => line.trim());
    const title = lines.find(line => claude ? line === 'Select model'
      : line === 'Select Model and Effort' || line === 'Advanced Reasoning' || line.startsWith('Select Reasoning Level for '));
    if (!title || seen.has(title) || !lines.some(line => /esc (?:to )?(cancel|back|close)/i.test(line))) return;
    seen.add(title);
    await tools.keys('\x1b');
    await wait(POLL_MS);
  }
}

// The requested startup argument and old confirmations can both disagree with the
// terminal after a manual switch. Only the current prompt footer can supply this label.
function effortFrame(agent, rows) {
  if (agent !== 'Claude' && agent !== 'Codex') return {};
  const footer = rows.map(row => row.trim()).filter(Boolean).slice(-5).reverse();
  for (const line of footer) {
    const match = agent === 'Claude'
      ? /^\S+ (low|medium|high|xhigh|max) · \/effort$/i.exec(line)
      : /^GPT-[\d.]+(?: [a-z]+)? (low|medium|high|xhigh|max|ultra)(?: fast)? · /i.exec(line);
    if (match) return { effort: match[1].toLowerCase() };
  }
  return { effort: null };
}

module.exports = { switchEffort, effortFrame };
