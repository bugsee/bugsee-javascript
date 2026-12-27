---
'@bugsee/replay': patch
---

Replay's CSS URL scrubber no longer keeps a secret because an earlier redaction removed a parenthesis, quote or comment end that a later reading pairs with. It also scrubs the unquoted arguments of a NESTED `image-set(` and the userinfo password of an absolute URL glued after an unquoted `url(...)`.
