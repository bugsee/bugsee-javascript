---
'@bugsee/performance': minor
---

`resource.*` page-load spans and fetch/XHR `http.client` spans now carry the free diagnostic fields of their `PerformanceResourceTiming` entry when the engine provides them: `network.protocol.name` / `network.protocol.version` (from `nextHopProtocol`), `resource.delivery_type`, `resource.render_blocking_status` (resource spans only), `resource.first_interim_response_ms` and `resource.final_response_headers_ms` (whole ms after the entry's `startTime`, which is before any redirect and earlier than `requestStart`), and `resource.content_encoding`. A field that is absent, empty, 0 (no interim response, or a cross-origin entry without `Timing-Allow-Origin`) or of the wrong type is omitted. `http.client` spans reuse the existing request-to-entry matcher, so an ambiguous entry is never guessed. `resource.*` spans also type-check `responseStatus` before emitting `http.status_code`. No new observers.
