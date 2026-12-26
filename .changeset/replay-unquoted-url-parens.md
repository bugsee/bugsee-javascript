---
'@bugsee/replay': patch
---

Replay's CSS URL scrubber now scrubs an unquoted `url()` whose path or query holds balanced parentheses (`url(/img/a(1).png?key=SECRET)`). It used to stop at the first `)`, so the token after it was recorded in clear. A malformed one (no balancing `)`, or a quote inside) has one body length of text plus up to the next `)` replaced, grown over every token that starts inside it and ends past it, tokenized the way a browser does (a quote inside an unquoted url body is plain text there). The scan stays linear.
