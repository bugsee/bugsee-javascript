---
'@bugsee/rrweb': patch
---

Session replay no longer records masked text in clear when a library that replaces `Array.from` (Prototype.js 1.6 / 1.7) loads after the recorder. Before, text that got a mask mark while a time-sliced snapshot was running could be recorded unmasked, and textarea values and inlined stylesheets could be wrong.
