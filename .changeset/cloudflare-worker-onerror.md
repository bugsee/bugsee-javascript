---
'@bugsee/cloudflare': patch
---

Worker handlers now report edge-context problems to `onError`. Every handler `withBugsee` wraps (`fetch`, `scheduled`, `queue`, `email`, `tail`, and a `WorkerEntrypoint` class including its RPC methods) tells the launch config's `onError` (or, if it has none, the one the isolate's client was launched with) about an invalid `flushTimeoutMs`, an abandoned flush and a failed capture or flush; before, these were dropped silently. An invalid `flushTimeoutMs` is told once per distinct message per `onError`; an abandoned flush is told once per abandoned invocation. Nothing is ever thrown into your handler.

New `flushTimeoutMs` option in the object form of the `withBugsee` config: the deadline in milliseconds of the incident flush a handler defers to `ctx.waitUntil` (default 15 s; `Infinity` is unbounded; an invalid value falls back to the default and is reported through `onError`). It is not passed to `launch`. A Durable Object does not inherit it: its flush holds the response open, so it keeps its own `flushTimeoutMs` option (default 3 s).
