// The W3C trace-context readers shared by the response-header path (http-spans) and the Resource Timing
// path (resource-server-timing): ONE validator for a backend `traceparent`, so the two cannot drift apart.

const VERSION_RE = /^[0-9a-f]{2}$/;
const TRACE_ID_RE = /^[0-9a-f]{32}$/;
const SPAN_ID_RE = /^[0-9a-f]{16}$/;
const ZERO_TRACE_ID = '0'.repeat(32);
const ZERO_SPAN_ID = '0'.repeat(16);

/** Extract the trace id and the BACKEND span id from a W3C `traceparent`-format value `00-<traceId>-<spanId>-<flags>`.
 *  Validated like @bugsee/capture's `parseTraceparent` (lowercase-normalized, reject the `ff` forbidden
 *  version + the all-zero trace/span ids) so a third-party backend's value is handled correctly, not just
 *  the (lowercase, conformant) Bugsee backend. Reimplemented inline — performance has no capture dep.
 *  Deliberately does NOT require the `flags` segment (we only need the span id) — slightly MORE lenient
 *  than `parseTraceparent`, which rejects a missing/non-hex flags field; that tolerance is desirable when
 *  reading a return header we did not author. */
export function parseTraceContext(
  value: string | undefined,
): { traceId: string; spanId: string } | undefined {
  if (value === undefined) return undefined;
  const [version = '', traceId = '', spanId = ''] = value.trim().toLowerCase().split('-');
  if (
    !VERSION_RE.test(version) ||
    version === 'ff' || // the forbidden version
    !TRACE_ID_RE.test(traceId) ||
    traceId === ZERO_TRACE_ID ||
    !SPAN_ID_RE.test(spanId) ||
    spanId === ZERO_SPAN_ID
  ) {
    return undefined;
  }
  return { traceId, spanId };
}

/** Pull the trace context out of a `Server-Timing` value: a `traceparent;desc="00-…"` metric entry. */
export function serverTimingTraceContext(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return /(?:^|,)\s*traceparent\s*;\s*desc="([^"]+)"/.exec(value)?.[1];
}
