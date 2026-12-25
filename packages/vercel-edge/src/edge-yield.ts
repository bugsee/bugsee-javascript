// The turn an edge report assembly takes between slices of a long read (#749). The default scheduler's `yield` is `setImmediate` only
// (Node, Bun), which workerd has only under `nodejs_compat`; and the browser's stand-ins do not carry over:
//  * a MessageChannel message does NOT let another request in on workerd (measured: the longest wait of a request that arrived
//    while a 200k-line report was assembled was unchanged, ~140 ms with or without it), so it is no yield here;
//  * a 0 ms timer does, and an isolate has no hidden page to throttle it.
// A timer (and `setImmediate`) is bound to the request that made it (#302): a yield taken by a report whose request has ended is never
// resumed ("Continuations for that request have been canceled"). That does not make this yield unsafe on top of what exists: a report that
// starts in a request without `waitUntil` and is awaited from a LATER request already hangs on main without any yield (measured on
// workerd with a 50-line capture, whose assembly never reaches a slice boundary), because the report path itself parks on request-bound
// tasks. The report path that works, `ctx.waitUntil(...)` / an awaited flush, keeps its request alive until the report has left.
// Every refusal (workerd forbids timers in global scope) is no yield, never a throw. A bounded flush collapses it (see the core client):
// the edge adapters flush with a deadline at once, so only an awaited `logException` / an unbounded flush is ever paced.
export function edgeYield(): Promise<void> {
  return new Promise<void>((resolve) => {
    const host = globalThis as unknown as {
      setImmediate?: (callback: () => void) => unknown;
      setTimeout?: (callback: () => void, ms: number) => unknown;
    };
    try {
      if (typeof host.setImmediate === 'function') {
        host.setImmediate(resolve);
        return;
      }
      if (typeof host.setTimeout === 'function') {
        host.setTimeout(resolve, 0);
        return;
      }
    } catch {
      // a host that refuses: no turn
    }
    resolve();
  });
}
