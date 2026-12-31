'use strict';

const fs = require('node:fs');

// A missing counter (older kernel or restricted mount) must never suppress a work report.
function memorySample(root = '/sys/fs/cgroup') {
  function read(file) {
    try { return fs.readFileSync(root + '/' + file, 'utf8').trim(); }
    catch { return ''; }
  }
  function count(value) {
    if (/^\d+$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
  }
  function fields(file) {
    return Object.fromEntries(read(file).split('\n').map(line => line.split(/\s+/)));
  }
  const v1 = !read('cgroup.controllers') && read('memory/memory.usage_in_bytes');
  const stat = fields(v1 ? 'memory/memory.stat' : 'memory.stat');
  const events = fields('memory.events');
  const sample = {
    limit: count(v1 ? stat.hierarchical_memory_limit : read('memory.max')),
    shmem: count(v1 ? stat.total_shmem ?? stat.shmem : stat.shmem),
    slab: count(stat.slab_unreclaimable),
    current: count(v1 || read('memory.current')),
    peak: count(read(v1 ? 'memory/memory.max_usage_in_bytes' : 'memory.peak')),
    anon: count(v1 ? stat.total_rss ?? stat.rss : stat.anon),
    file: count(v1 ? stat.total_cache ?? stat.cache : stat.file),
    max: count(v1 ? read('memory/memory.failcnt') : events.max),
    oom: count(events.oom), oomKill: count(events.oom_kill),
    high: count(events.high), low: count(events.low), oomGroupKill: count(events.oom_group_kill)
  };
  return Object.values(sample).some(n => n !== undefined) ? sample : undefined;
}

module.exports = { memorySample };
