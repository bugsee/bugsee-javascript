---
'@bugsee/bun': minor
'@bugsee/node': minor
'@bugsee/bugsee': minor
---

On Bun, CPU profiling now samples every 10 ms (was 1 ms) and rolls the profiler in 15 s chunks (was up to 60 s), so the rollover no longer freezes a busy server. Bun's profiler stop runs synchronously on the JS thread and costs about 25 microseconds per collected sample: at the old defaults a saturated server stalled for 820-870 ms once a minute and held 36-125 MB more memory; at the new ones the stall is 3-23 ms per chunk and the memory +5 MB. A report still covers its whole `maxRecordingTime` window by merging every retained chunk, within the existing memory backstop. `profilingSamplingIntervalMicros` still overrides the interval. Node is unchanged (1 ms, 60 s chunks). Shorter chunks each carry their own call tree, so a very large `maxRecordingTime` reaches the retained-node cap sooner (oldest chunk dropped, profile marked truncated).
