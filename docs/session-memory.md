# Diagnosing a session that ran out of memory

## What the owner sees

Show one estimate in GiB against the session limit and the age at termination.
Add anonymous memory, shared memory (including tmpfs) and unreclaimable slab.
These pages cannot simply be dropped and reread. Some can still swap and this
estimate excludes other kernel allocations. Keep the total, file count, peak,
limit and events with the sample for diagnosis.

The authenticated work report carries the sample every 30 seconds during work
and once when work ends. The same database update records hub receipt time.
A new launch clears the sample. The update checks the launch identifier
atomically because a callback token can survive a resume. Missing, malformed
or late readings leave activity reporting intact. Only show a sample received
within the terminated container's lifetime. Recovery and session reads use
the same policy so opening the list cannot erase the stored advice. Transport delays and clock skew make the age approximate.

## When to suggest a cause

- Allow 45 seconds for one reporting interval plus delivery and scheduling
  slack. A missed interval or a long idle period leaves the cause open.
- At 90% retained use there is little headroom even after discarding cache.
  Offer a higher limit only below the hub ceiling.
- Mention both a spike and possible node pressure only if the total lifetime peak was at most half the
  limit and both max and OOM counters were zero. Even doubling observed use
  would fit. A sudden allocation after the report is still possible.
- A private cgroup namespace can hide ancestors. Compare memory.max with the
  configured limit and check for a binding pod budget that other containers
  can consume. Allow downward rounding by less than 64 KiB for page alignment.
  Conflicting limits, missing evidence and intermediate readings stay neutral.

## Alternatives rejected

Total charge includes reclaimable cache. Subtracting all files would ignore
tmpfs and dirty pages. A working set based on inactive file pages still counts
hot clean cache. Anonymous use alone misses shared and kernel allocations.

The [kernel counters](https://docs.kernel.org/admin-guide/cgroup-v2.html#memory-interface-files)
are cumulative. Max counts attempts to exceed the boundary even when reclaim
succeeds, OOM counts impending allocation failures and kills include global
kills. None dates the final event. Explicit platform evictions still follow
the recovery path.

A separate poll adds idle traffic and could inadvertently keep a session alive.
An idle reading is unsuitable for a live gauge.
