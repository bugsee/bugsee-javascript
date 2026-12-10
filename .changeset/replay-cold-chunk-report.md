---
'@bugsee/browser': patch
---

A report built right after `launch()` on a cold ESM load no longer ships without a replay. With code-splitting the replay recorder is a lazy chunk fetched over the network, and a report assembled before it arrived had no `replay.bin` at all (Chromium and Firefox; the IIFE build and a warm cache load it fast enough). The report now waits for the chunk, at most 3 seconds, and carries the recorder's opening snapshot; past the bound, or when the chunk fails to load, it ships without a replay as before. A page hide, `flush()` or `stop()` ends the wait at once and no report waits again until the chunk has loaded (a report logged after an explicit `flush()` in that few-second window ships without a replay), and reports queued during one wait share a single deadline. A report whose window already contains the recorder is unchanged.
