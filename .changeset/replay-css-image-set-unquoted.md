---
'@bugsee/replay': patch
---

Replay's CSS URL scrubber now also scrubs an UNQUOTED argument of `image-set(` / `-webkit-image-set(` (`image-set(/p?key=S 1x)`): a browser drops it as invalid, but the recording carries it as authored, so the secret stayed in clear. Unquoted words at the top level of the body are scrubbed as a path (a `data:` start is a path, not an inline image); a word over 8 KiB is replaced whole. An absolute URL there also has its userinfo password redacted.
