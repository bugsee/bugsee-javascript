---
'@bugsee/replay': patch
---

Replay's CSS URL scrubber now finds `url(` and `image-set(` openers with a CSS Syntax tokenizer (one forward cursor over the whole text) as well as by search. A stray quote, a newline-terminated string, or a `url(` inside a string, a comment or a longer name (`xurl(`) can no longer hide a real `url(` / `image-set(` request that follows it. The `image-set(` strings are scrubbed before the `url(` pass, an unquoted `url(` inside an `image-set(` keeps its quotes as plain text, and a quoted `url(` that opens inside an unreadable span takes its string with it. A second, fail-closed pass still redacts every textual `url(` / `image-set(` (in a comment or a string too). A body or string whose text grew past the 8 KiB bound because of the first pass's markers is replaced whole (over-redaction). The tokenizer pass is skipped for text with no `url(`, `-set(` or backslash. The scan stays linear, including repeated `image-set(` openers with an unclosed comment.
