---
'@bugsee/replay': patch
---

Replay's CSS URL scrubber now scrubs an unquoted `url()` whose path or query holds balanced parentheses (`url(/img/a(1).png?key=SECRET)`). It used to stop at the first `)`, so the token after it was recorded in clear. A malformed one with no balancing `)` is scrubbed to the end of the text. The scan stays linear.
