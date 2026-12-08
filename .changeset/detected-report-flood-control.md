---
'@bugsee/core': minor
'@bugsee/browser': minor
'@bugsee/node': minor
'@bugsee/bun': minor
'@bugsee/webworker': minor
'@bugsee/webview': minor
'@bugsee/vercel-edge': minor
'@bugsee/cloudflare': minor
'@bugsee/electron': minor
---

**Flood control for detected reports** (new launch option `limitDetectedReports`, on by default). Uncaught errors, unhandled rejections and HTTP errors are limited to 5 reports per signature (the backend's grouping inputs, cause chain included) in any 10 minutes, and 100 detected reports in any hour (sliding windows). `false` turns it off; `{ perSignature, perSignatureWindowMs, maxReports, maxReportsWindowMs }` tunes it. Bug reports, `logException`, hangs, native crashes and the first report of a process that is about to exit are never limited. The budget is spent only for a report that is really sent (an ignored or `before`-vetoed report costs nothing). Dropped reports are counted: `onError` is told once per kind, and the next detected report sent carries `Not sent (flood control)` lines in its description. Electron main also limits the detected reports a renderer forwards.

Recovery and reporting fixes:
- A pending-report marker an older SDK stored under an id that is not a plain token (`order:42`) is recovered once, under a deterministic key, and matched to a bundle that SDK staged. It is not purged, and it is not uploaded twice.
- `null` reads as absent in every optional request field.
- `ignoreErrors` matches a report that carries JSON nulls.
- request.json carries only values the upload contract declares. An unknown issue type, mechanism, non-string label or non-string origin is sent as the nearest valid value. An unknown severity is sent as the configured `reportDefault{Crash,Error,Bug}Priority`. `onError` gets one diagnostic per assembly, and it is not repeated when the bundle is rebuilt after a stream-assembly failure.
- If a recovered marker's attributes are not an object, they are sent as `{}`. If its user identifier is not a string, it is not sent. `onError` is told in both cases.

**`ReportHandler.before` fails open.** Only an explicit `null` vetoes a report.
- What is sent is built only from what `before` produced, and nothing it changed or removed is ever put back.
- If `before` throws, `onError` is told and the report is sent with the in-place edits it made.
- If `before` returns a copy that is not a whole request, `onError` is told once and the copy is sent: a field that fails its check is left out or sent empty, and only the ids, type, severity and the source's type and mechanism come from the original. A copy without a report (`{}`) sends a minimal report.
- If it returns anything else (undefined, an array, the report alone), `onError` is told once and the request is sent as its in-place edits left it, a broken field left out or emptied.
- An `async` `before` is not awaited: `onError` is told once and the report is sent as the request stood when `before` returned, detached from later edits. Anything it scrubs after its first `await` is sent unscrubbed.
- A field `ReportHandler.after` (or anything else) sets to the wrong type is left out by assembly, told once.
- If `before` throws, `onError` is told twice: its error, then `ReportHandler.before threw: the report was sent as the request stood when it threw`.
- `report.email` already holds the user identifier when `before` runs, so deleting it or setting it to `null` sends no email.
- A minimal report, and a report whose crash a handler broke or made unserialisable, carry the content-stripped crash (the exception names and frames, never a reason, local or source line), so they group with the full report.
- An `after` that leaves the request unsendable (the report or the source deleted) has a minimal report sent, told once. The recovery marker is rewritten with what `after` left, and removed when that rewrite fails.

**`report.attributes` reach the bundle.** They are written into the manifest attributes over the global and request-context ones (the HTTP-error detector's `http_status_code`, `http_method`, `http_url` and `http_status_text` were lost before). Only attribute values (a string, a finite number, a boolean, a list of strings) are sent; the rest are left out and counted in one `onError` diagnostic. A handler that deletes them or sets them to `null` sends none.

**crash.json always has the shape the backend reads**: a crash that cannot be serialised is sent stripped, and a nested part of the wrong type (a frame, a cause, a name) is left out or coerced, told once. A `source.type` outside the trigger list is sent as the issue type's trigger. The description's stack lines are scrubbed like the crash frames (no URL query tokens, no absolute paths).

This holds on every entry point, Electron main included (a forwarded renderer report that is not a whole request is sent the same way). What can still be partial: a `before` that throws half-way, an `async` one, or one that returns garbage after editing in place. An application that must never send unscrubbed data should scrub synchronously, wrap its scrubber and set the fields to safe values in a `finally` block.
