---
'@bugsee/replay': patch
---

Replay now scrubs secret query values from the CSS text it recorded as written: inserted and replaced stylesheet rules (`insertRule`, `replace`, `replaceSync`), `setProperty` on a rule, adopted stylesheets, and the text of `<style>` elements. A string URL in `@import "..."` is now redacted too. In rules and `<style>` text only what a browser would request is redacted. A `url(` split over two text nodes or two events is only redacted in its first piece.
