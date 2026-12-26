---
'@bugsee/replay': patch
---

Replay's CSS URL scrubber now scrubs an unquoted `url()` whose path or query holds balanced parentheses (`url(/img/a(1).png?key=SECRET)`). It used to stop at the first `)`, so the token after it was recorded in clear. A malformed one (no balancing `)`, or a quote inside) has up to one body length of text replaced. The scan stays linear.
