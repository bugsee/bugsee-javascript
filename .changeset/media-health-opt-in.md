---
'@bugsee/browser': minor
'@bugsee/bugsee': minor
---

New opt-in `captureMediaHealth: true` launch option (browser; off by default): `<video>` / `<audio>` stalls (`media.stall`), `MediaError` codes (`media.error`) and bursts of dropped video frames (`media.dropped-frames`, sampled every 5 s per playing video, at most 8 videos at a time) as breadcrumbs. Elements are described by tag / id / class and skipped when masked, source URLs are sanitized, volume is capped, and no element is retained. `navigator.mediaCapabilities` results are not captured (they exist only for queries the app made).
