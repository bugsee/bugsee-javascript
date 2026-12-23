---
'@bugsee/cloudflare': patch
'@bugsee/vercel-edge': patch
---

`honoOnError` now files ONE report whose `handled` flag reflects whether the app's own `handler` recovered: handled when it returns a response, unhandled when it throws or rejects (or when no handler is given). The report is filed after the handler settles. `captureEdgeError` gains a `recovered` option.
