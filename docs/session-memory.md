# Interpreting an out-of-memory end

A termination reason alone does not establish which memory pool was exhausted.
Keep explicit platform evictions on the recovery path. For an agent OOM, avoid
a restart loop and give advice only with evidence from that container.

The existing authenticated work report runs every 30 seconds during work and
once at the end. Store one sample with the hub receipt time in the same update.
A separate poll would add idle traffic and could inadvertently keep a session
alive. An idle reading is unsuitable for a live gauge. Reject a receipt outside
the terminated container's lifetime, including one from a previous resume.
Transport delays and clock skew make the age approximate.

Total charge includes potentially reclaimable file cache. Add anonymous memory, shared
memory (including tmpfs) and unreclaimable slab as a lower estimate of what
cannot simply be dropped and reread. Some pages can still swap. A working
set based on inactive file pages would also count hot but clean cache. Keep the file count, total,
peak and events too. Subtracting all files would treat dirty pages as free.

Allow 45 seconds for one report interval plus scheduling and delivery slack.
A missed interval or a long idle period leaves the cause open. This estimate
at 90% leaves little headroom even after discarding cache. Conversely require
at least double the observed lifetime peak in capacity and zero max and OOM
events before suggesting node pressure. This deliberately leaves a wide
uncertain range. Even a low reading can precede a sudden allocation. The [kernel counters](https://docs.kernel.org/admin-guide/cgroup-v2.html#memory-interface-files)
are cumulative. Max counts attempts to exceed the boundary even when reclaim
succeeds, OOM counts impending allocation failures and kills include global
kills. None dates the final event. Compare memory.max with the configured
container limit and any pod limit because a private cgroup namespace can
hide ancestors. A shared budget can be consumed by other containers. Avoid
session-specific advice if it binds or the limits disagree. Older kernels without a
peak or local event counters cannot support the low-use inference. Older
images and early startup failures get neutral advice.
