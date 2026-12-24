---
'@bugsee/bun': patch
'@bugsee/node': patch
---

`Bun.serve({ error })`: when the application passes its own `error` callback, the report for a throwing or rejecting `fetch` handler is now filed after that callback settles. It is handled if the callback returned a Response (sync or async), and unhandled if it returned nothing, threw or rejected. Exactly one report is filed, including when the callback rethrows. With no `error` callback the report is filed immediately as unhandled, as before. The report keeps the request's context and the original call site. A report still held back (waiting for, or claimed by, the callback) is filed unhandled on `flush()`, `stop()` and before a crash exit, never lost, and after 5 s if the callback is never entered.
