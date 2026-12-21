import {
  createTraceparentDecorator,
  type PropagationTarget,
  type RequestDecorator,
} from '@bugsee/capture';
import { readContextIds } from '@bugsee/core';

// Native trace-context propagation. Builds the
// outgoing-request decorator that injects `traceparent` + the `bugsee=` tracestate from the ACTIVE per-request
// context — NOT the performance extension's `getActiveSpan`. That remains the right call even after the request-scoped active-span store
// (which made the controller's slot request-scoped on Node): this decorator lives in the BASE
// @bugsee/node launch, so it must work with the opt-in APM extension absent entirely, and the request
// context is the source that is always present. Propagation works without the OTel extension too.
//
// Node has no same-origin concept (no `location.origin`), so propagation is ALLOWLIST-DRIVEN: without
// `tracePropagationTargets` nothing is injected — a backend must not leak its trace topology to the
// third-party APIs it calls. `propagateTrace: false` disables it entirely.

/** The per-request trace the decorator reads (the node RequestContextStore's current context trace). */
interface TraceSource {
  getCurrent(): { trace?: { traceId: string; spanId: string; sampled: boolean } } | undefined;
}

export interface TracePropagationOptions {
  /** Master switch (default true). `false` → no decorator (nothing is ever injected). */
  propagateTrace?: boolean;
  /** Targets allowed to receive `traceparent` (substring, RegExp, URLPattern, or a URLPattern init object; init objects need a platform `URLPattern` (Node 24+, Bun, modern browsers) and are ignored (and reported) where it is missing). Node has no same-origin default, so
   *  without this nothing is propagated. */
  tracePropagationTargets?: ReadonlyArray<PropagationTarget>;
  /** Where an invalid `tracePropagationTargets` is reported. */
  onError?: (error: unknown) => void;
}

/**
 * Build the native propagation decorator, or `undefined` when disabled. Sourced from the per-request
 * context; carries the launch's session-correlation id (`bugsee=s<id>`) + the record flag.
 */
export function buildTracePropagationDecorator(
  store: TraceSource,
  api: { readonly sessionId: string },
  options: TracePropagationOptions,
): RequestDecorator | undefined {
  if (options.propagateTrace === false) {
    return undefined;
  }
  return createTraceparentDecorator({
    getActiveSpan: () => {
      // Fail-safe: this decorator runs inline in the wrapped fetch/XHR (before the original), so a
      // throwing custom store would propagate synchronously out of the APPLICATION's own request.
      // Degrade to "no active trace" instead — the headers are enrichment, never the request.
      let trace: { traceId: string; spanId: string; sampled: boolean } | undefined;
      try {
        // Read ONCE, guarded, into plain values (round 20): the context is the application's to write.
        trace = readContextIds(store.getCurrent())?.trace;
      } catch {
        return undefined;
      }
      // Only a W3C id pair is propagated: anything else is a malformed `traceparent` for the downstream service. `readContextIds`
      // applies the one W3C rule (`w3cId`, round 21; an upper-case id lower-cased), as request.json and the SSR traceparent do.
      return trace === undefined
        ? undefined
        : {
            getTraceId: () => trace.traceId,
            getSpanId: () => trace.spanId,
            isSampled: () => trace.sampled,
          };
    },
    getBugseeState: () => ({ record: true, sessionId: api.sessionId }),
    ...(options.tracePropagationTargets !== undefined
      ? { allowlist: options.tracePropagationTargets }
      : {}),
    ...(options.onError !== undefined ? { onError: options.onError } : {}),
  });
}
