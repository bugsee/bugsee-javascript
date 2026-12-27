---
'@bugsee/replay': patch
---

Replay CSS scrubbing: an over-long `url()` or `image-set()` string that starts with a quote and then `data:` or `blob:` is no longer taken for an inline image, so its secret query value is redacted.
