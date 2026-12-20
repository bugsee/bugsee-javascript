---
'@bugsee/performance': minor
---

A cross-origin `fetch`/XHR `http.client` span now records the backend span id (`bugsee.server_span_id`) from `PerformanceResourceTiming.serverTiming` (a `traceparent;desc="00-..."` metric; the backend must send `Timing-Allow-Origin`), when the response headers cannot be read. Browser only. The Resource Timing entry carries no request id, so it is matched on URL, initiator and start time on one monotonic clock; when two requests to the same URL are too close to tell apart, or the matcher cannot be sure, nothing is attached. The entry is published after the response body, so the span is recorded at once and enriched later (until its transaction finishes, at most 30 s). `Span.recordChildSpan` now returns a `RecordedChildSpan` handle (`setAttribute`) instead of `void`; the type is exported. Measured: WebKit exposes `serverTiming` for same-origin entries only, so there the link is absent.
