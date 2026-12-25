// The turn an edge report assembly takes between slices of a long read (#749). The default scheduler's `yield` is `setImmediate` only
// (Node, Bun), which workerd has only under `nodejs_compat`; and the browser's stand-ins do not carry over:
//  * a MessageChannel message does NOT let another request in on workerd (measured: the longest wait of a request that arrived
//    while a 200k-line report was assembled was unchanged, ~140 ms with or without it), so it is no yield here;
//  * a 0 ms timer does, and an isolate has no hidden page to throttle it. It is bound to the request that made it (#302), which is
//    safe: a report only leaves from inside `waitUntil` / an awaited flush, and both keep that request alive until it has.
// Every refusal (workerd forbids timers in global scope) is no yield, never a throw. A bounded flush collapses it (see the core client).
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
