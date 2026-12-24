---
'@bugsee/performance': minor
'@bugsee/bugsee': minor
---

APM spans now carry the Bugsee session id as `session.id` (the OpenTelemetry name the Android SDK also writes) on every transaction root and span, in the continuous upload, the OTLP tee and the report's `performance.json`. It is the same per-launch id the report session already sends, so it adds no new identifier; it lets the viewer pair a report with its spans by session and time window. The attribute is SDK-owned: a value an app or a consumed OpenTelemetry span already set under that key is replaced. The id is stamped after the span filter, because the default sanitizer redacts the key `session.id`.
