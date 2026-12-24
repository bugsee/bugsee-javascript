# @bugsee/cloudflare

The Bugsee SDK for Cloudflare Workers (`workerd`): it captures errors, logs and network calls inside your Worker, Durable Objects, Cron, Queue, Email and Tail handlers, and uploads a report when something goes wrong.

Part of the Bugsee JavaScript SDK (public beta, 0.1.0-beta.x).

Install this package directly in Worker projects. It is the `@bugsee/vercel-edge` edge build with the platform identity set to Cloudflare, so you do not install that package separately. Edge isolates run only Web APIs (`fetch`, `Request`, `Response`, `crypto.subtle`), and capture is incident-driven: data is buffered in memory and uploaded only when an incident happens (a handled `logException`, a thrown handler error, or an unhandled rejection). A clean request uploads nothing.

## Install

```sh
npm install @bugsee/cloudflare
# or
pnpm add @bugsee/cloudflare
# or
yarn add @bugsee/cloudflare
```

Required: enable Node.js compatibility in `wrangler.toml`. The SDK imports `node:async_hooks` for per-request context, and without the flag your Worker fails to start.

```toml
# wrangler.toml
compatibility_flags = ["nodejs_compat"]
```

## Usage

Wrap everything your Worker exports with `withBugsee`. The first argument is a function that receives `env`, because Cloudflare exposes secrets only inside handlers. The client launches on the first invocation and is cached for the isolate's lifetime.

```ts
import { withBugsee } from '@bugsee/cloudflare';

export default withBugsee((env) => env.BUGSEE_APP_TOKEN, {
  fetch: async (request, env, ctx) => new Response('ok'),
  scheduled: async (controller, env, ctx) => {
    /* Cron */
  },
  queue: async (batch, env, ctx) => {
    /* Queue consumer */
  },
  email: async (message, env, ctx) => {
    /* Email */
  },
  tail: async (events, env, ctx) => {
    /* Tail Worker */
  },
});
```

Each handler runs in its own Bugsee context, errors are captured and rethrown, and the upload is flushed through that handler's `ctx.waitUntil`, so it survives the isolate freezing after the response. Each non-fetch trigger is labeled (cron, queue, email, tail) so a report says which trigger fired. Email addresses and message bodies are never captured. For `fetch`, the report also includes Cloudflare's coarse geo and network metadata from `request.cf` (colo, country, city, timezone, ASN, TLS version).

SDK-internal problems found while a handler runs (an invalid `flushTimeoutMs`, an abandoned flush, a failed capture or flush) go to the `onError` of your launch config (or, if it has none, the one the isolate's client was launched with, or else the first launch config with an `onError` that has run); they are never thrown into your handler. This holds for every handler above and for a `WorkerEntrypoint` class. To set the deadline of the deferred flush, use the object form of the config: `withBugsee((env) => ({ appToken: env.BUGSEE_APP_TOKEN, flushTimeoutMs: 25_000, onError }), handler)` (default 15 s; `Infinity` is unbounded). A Durable Object does not inherit it (its flush holds the response open, so it has its own `flushTimeoutMs` option, default 3 s). An invalid value is told once per distinct message per `onError`.

`withBugsee` also accepts a `WorkerEntrypoint` class. Pass `{ instrumentRpcMethods: true }` to wrap its RPC methods too.

### Hono

`withBugsee` only sees errors that propagate out of your handler, and Hono catches a route's thrown error and answers through `app.onError` (by default a plain `500`), so nothing would be reported. Register `honoOnError()` as the app's error handler: it reports the error and answers as Hono would have. Pass the app itself to `withBugsee`.

```ts
import { honoOnError, withBugsee } from '@bugsee/cloudflare';
import { Hono } from 'hono';

const app = new Hono();
app.onError(honoOnError());
app.get('/boom', () => {
  throw new Error('route failed');
});

export default withBugsee((env) => env.BUGSEE_APP_TOKEN, app);
```

A Hono `HTTPException` is deliberate control flow and is not reported; its own response is returned with the headers your middleware set, and unexpected errors are also logged with `console.error`, as Hono's default does. To keep your own error response (a JSON body, say), pass it inline as `app.onError(honoOnError({ handler: (err, c) => c.json({ error: 'internal' }, 500) }))` (stored in a variable first, give the context type: `honoOnError<Context>({ ... })` with `Context` from `hono`): your handler runs for every error (an `HTTPException` included) and its response is used. The report is filed once your handler settles: handled if it returned a response, unhandled if it threw or rejected (the same error rethrown is not reported twice). A handler that never settles files nothing; without a `handler` the report is filed immediately, as unhandled.

A sub-app with no `onError` of its own falls through to the parent's `honoOnError()`. A sub-app with its own `onError` handles its errors itself, so wrap that handler to keep its response: `sub.onError(honoOnError({ handler: yourSubHandler }))`. To skip errors your handler maps to expected responses (a validation error to a 400, say), use the global `ignoreErrors` option.

If you wrote the wrapper lambda `{ fetch: (req, env, ctx) => app.fetch(req, env, ctx) }`, drop it: pass `app` itself (or `{ fetch: app.fetch }`), because an inline lambda is typed with the minimal `ExecutionContext` and `app.fetch` expects Hono's richer one.

`honoOnError` must run inside `withBugsee`: the report is flushed through that invocation's `ctx.waitUntil`, so on an app that is not wrapped the report can be lost when the isolate freezes.

`honoOnError()` finds the client launched by `withBugsee`. If you launch with a custom `carrier` option, pass the same `carrier` to `honoOnError({ carrier })`.

`withBugsee` returns the object to use as your Worker's default export; call `app.route(...)`, `app.onError(...)` and the like on the original `app`, not on the returned value.

### Durable Objects

A Durable Object is bound separately from the module handlers, so wrap its export with `instrumentDurableObject`:

```ts
import { instrumentDurableObject } from '@bugsee/cloudflare';

class CounterBase extends DurableObject<Env> {
  async fetch(request: Request) {
    /* ... */
  }
  async alarm() {
    /* ... */
  }
}

export const Counter = instrumentDurableObject((env) => env.BUGSEE_APP_TOKEN, CounterBase, {
  instrumentRpcMethods: true, // optional, also wraps RPC methods (default off)
});
```

SDK-internal problems found while a Durable Object runs (an invalid `flushTimeoutMs`, an abandoned flush) go to the first `onError` that is set: the one in the options above, then the one in this class's launch config, then the one the isolate's client was launched with (or, if it was launched without one, the first launch config with an `onError` that has run). The last only works when the Worker's `withBugsee`/`launch` runs in the same isolate as the Durable Object, which a deployed Durable Object often does not. Give the Durable Object its own `onError` if you need to be sure.

## Options

Instead of a token string, the callback passed to `withBugsee` (or `instrumentDurableObject`) may return an options object that includes `appToken`:

```ts
export default withBugsee(
  (env) => ({ appToken: env.BUGSEE_APP_TOKEN, appVersion: '1.4.2' }),
  { fetch: async () => new Response('ok') },
);
```

The options are the same as for `launch(appToken, options)`: `appVersion`, `appBuild`, `captureLogs`, `captureNetwork`, `maxDataSize`, plus:

- `flushTimeoutMs`: the deadline of the flush a handler defers to `ctx.waitUntil` (default 15 s). It belongs to the wrapper and is not passed to `launch`; see above for its `onError` reporting. It applies to Worker handlers only: in the launch config of `instrumentDurableObject` it is ignored (use that function's own `flushTimeoutMs` option).
- `maxTenantPartitions`: Durable Objects for different customers can share one isolate, so capture is kept per Durable Object id and an incident uploads only the faulting tenant's data. The `maxDataSize` budget (10 MB by default) is divided across `maxTenantPartitions + 1` buffers (default 8 + 1). Lower `maxTenantPartitions` if your Workers host few tenants, to give each more room.

## App version and build

Reports carry the version and build of your app. The most direct way is to pass them to `launch`:

```ts
launch(env.BUGSEE_APP_TOKEN, { appVersion: '2.4.1', appBuild: '381' });
```

Bugsee can also pick them up at build time. The Bugsee Vite and webpack plugins inject the constants `__BUGSEE_APP_VERSION__` and `__BUGSEE_APP_BUILD__` automatically when you give `appVersion` and `appBuild` to the plugin, or when `BUGSEE_APP_VERSION` and `BUGSEE_APP_BUILD` are set in the build environment. You can also define those two constants yourself in your bundler, or set `__BUGSEE_APP_VERSION__` and `__BUGSEE_APP_BUILD__` as globals before launching. At runtime the process environment is read as well: `BUGSEE_APP_VERSION` and `BUGSEE_APP_BUILD` (blank values are ignored) apply below the build-time constants. Options passed to `launch` always win over the build-time values.

If no version can be found, Bugsee logs a single warning to the console and reports the version as `0.0.0` and the build as `0`.

## Flood control (`limitDetectedReports`)

Passed through to the edge core (`@bugsee/vercel-edge`). Detected reports are the ones the SDK detects itself (an unhandled rejection, an HTTP error with `detectHttpErrors`); the budgets belong to the isolate's client. Detected reports are flood-controlled by default; your own `logException`, a bug report and `upload()` never are (the errors a framework adapter or a server adapter reports for you, an error hook or a request error, are detected reports and are limited). With `limitDetectedReports: false` adapter reports are not flood-controlled, but they share the application's `logException` storm guard (they can use up its allowance). An error flood control dropped from an adapter stays quiet for the window `error` of the same object (one incident); the first report that ends a Node process is still filed. At most 5 reports of one signature (same report type, exception name, reason and first application frame, through the cause chain) in any 10 minutes, and at most 100 detected reports in any hour (both sliding windows). A budget is spent only by a report that is really sent (one your `before` handler vetoes costs nothing). Drops are counted: the first drop of each kind is reported once through `onError`, and the next detected report that is sent carries `Not sent (flood control): N ...` lines in its description. `relaunch()` starts every budget over. An invalid value keeps flood control on and is reported through `onError`; an invalid field keeps that field's default.

```ts
launch(appToken, {
  limitDetectedReports: { perSignature: 10, perSignatureWindowMs: 60_000, maxReports: 500, maxReportsWindowMs: 3_600_000 },
});
launch(appToken, { limitDetectedReports: false }); // detected reports are not limited at all
```

## Links

- Repository: https://github.com/bugsee/bugsee-javascript/tree/main/packages/cloudflare
- Bugsee: https://bugsee.com

## License

MIT. See the LICENSE file.
