---
'@bugsee/replay': patch
---

Replay's CSS URL scrubber now finds `url(` and `image-set(` openers with a CSS Syntax tokenizer (one forward cursor over the whole text) instead of a text search. A stray quote, a newline-terminated string, or a `url(` inside a string, a comment or a longer name (`xurl(`) can no longer hide a real `url(` / `image-set(` request that follows it, and is no longer read as one. The `image-set(` strings are scrubbed before the `url(` pass, an unquoted `url(` inside an `image-set(` keeps its quotes as plain text, and a quoted `url(` that opens inside an unreadable span takes its string with it. A `url(` that a browser would not request (inside a comment or a string) is left as it is. The scan stays linear, and the repeated-`image-set(`-with-an-unclosed-comment quadratic scan is gone.
