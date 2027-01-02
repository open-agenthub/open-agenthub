'use strict';

const fs = require('node:fs');

// A command can have its own process group. Remember its birth time before
// Ctrl+C can orphan it, and never signal a PID that has since been reused.
function identity(pid) {
  try {
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (!['Z', 'X'].includes(fields[0])) return { parent: Number(fields[1]), born: fields[19] };
  } catch { /* The process can finish during enumeration. */ }
}

function stopRun(term) {
  const root = identity(term.pid);
  if (!root || root.parent !== process.pid) return null;
  const tree = new Map([[term.pid, root.born]]);
  function collect() {
    const children = new Map();
    for (const name of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      const item = identity(Number(name));
      if (!item) continue;
      if (!children.has(item.parent)) children.set(item.parent, []);
      children.get(item.parent).push([Number(name), item.born]);
    }
    for (const [pid, born] of tree) {
      if (identity(pid)?.born !== born) {
        tree.delete(pid);
        continue;
      }
      for (const [child, start] of children.get(pid) || []) tree.set(child, start);
    }
  }
  function signalTree(signal, includeRoot) {
    for (const [pid, born] of tree) {
      if (!includeRoot && pid === term.pid) continue;
      if (identity(pid)?.born !== born) continue;
      try { process.kill(pid, signal); } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
  }
  collect();
  if (identity(term.pid)?.born !== root.born) return null;
  term.write('\x03');
  const start = Date.now();
  const timer = setInterval(() => {
    collect();
    const elapsed = Date.now() - start;
    if (elapsed >= 10000) signalTree(elapsed >= 12000 ? 'SIGKILL' : 'SIGTERM', true);
  }, 100);
  return async function finish() {
    clearInterval(timer);
    // Finish writers before taking the final snapshot, even after a clean CLI exit.
    for (let attempt = 0; attempt < 40; attempt++) {
      collect();
      if (!tree.size) return;
      signalTree(attempt < 20 ? 'SIGTERM' : 'SIGKILL', false);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };
}

module.exports = { stopRun };
