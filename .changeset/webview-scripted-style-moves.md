---
'@bugsee/webview': patch
---

A secure field moved, resized or revealed only by a stylesheet edited from script (`insertRule`, `deleteRule`, a rule's style, `adoptedStyleSheets`, `replaceSync`) now gets its mask moved: in the top frame, a shadow root and a sub-frame. Covers 64 secure fields of a frame, visible ones first (further ones behave as before); a rule that moves an `<iframe>` itself is not covered yet.
