---
'@bugsee/replay': patch
---

Replay's CSS URL scrubber no longer keeps an over-long string that starts with a quote and then `data:` / `blob:` (a browser reads it as a relative URL, not an inline image). Where the text search reads an `image-set(`, a quote or `/*` in an unquoted `url(` that is a plain file name (`url(a"b)`; no blank, `(`, `;`, brace or `@`), outside strings and comments, is now part of that url, so in the usual case it no longer deletes the text after the `image-set(`, or hides the secret that follows.
