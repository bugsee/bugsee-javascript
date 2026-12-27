---
'@bugsee/replay': patch
---

Replay's CSS URL scrubber now also scrubs the text glued to the closing `)` of an unquoted `url(` (a browser ends the url at its first unescaped `)`, but the recording carries the rest as authored): `url(/a\(1).png?key=S)`, `url(/a\28 1).png?key=S)`, `url(/a(1)/*)*/.png?key=S)`, `url(/a(1)).png?key=S)` and `url(/a)b(c.png?key=S)` no longer leave the secret in clear. The glued text ends at a blank, `;`, `{`, `}`, a quote, a comment or a `)` with nothing glued after it, and before any `url(` / `image-set(` opener; over 8 KiB it is replaced whole.
