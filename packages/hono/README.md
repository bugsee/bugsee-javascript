# @bugsee/hono

Hono adapter for the Bugsee SDK: per-request context, `http.server` tracing and error reporting for Hono apps hosted on Node.js or Bun.

Part of the Bugsee JavaScript SDK (public beta, 0.1.0-beta.x).

Install this package directly in Hono apps, on its own: it depends on `@bugsee/bugsee` and re-exports it, so `launch()` and the adapter API come from this one package. On Bun, also install `@bugsee/bugsee` and import `launch` from `@bugsee/bugsee/bun` (the Bun build, with performance monitoring), while `setup*` still comes from this package.

## Install

```sh
npm install @bugsee/hono
# or
pnpm add @bugsee/hono
# or
yarn add @bugsee/hono
```

Requires Node.js 18 or newer. No peer dependency is declared: the adapter only uses the shape of your `hono` app, so every Hono 4.x and 5.x works. Transactions are named by the route pattern that handled the request (`GET /users/:id`). On Hono 4 that comes from `req.routePath`. Hono 5 removed it, so the adapter reads the same match data structurally from your own request object (it imports nothing from `hono`, so it works the same when your app is bundled for the edge). If the data cannot be read, the transaction name falls back to the request path.

## Usage

Call `launch()` as early as possible, at the top of your server entry. On a server it returns the client directly. Then pass your app to `setupHono`.

```ts
// server.ts (Node.js)
import { launch, setupHono } from "@bugsee/hono";
import { Hono } from "hono";

launch("YOUR_APP_TOKEN");

const app = new Hono();
setupHono(app);
// ... your routes ...
```

On Bun, import `launch` from the umbrella Bun entry instead (the rest of the file is unchanged):

```ts
// server.ts (Bun)
import { launch } from "@bugsee/bugsee/bun";
import { setupHono } from "@bugsee/hono";
```

## What it does

`setupHono` registers one middleware. Call it before your routes. It opens a per-request context, continues an inbound W3C `traceparent`, starts an `http.server` transaction, and after `next()` reports the error read from `c.error`, as `handled: false` (never a crash). The SDK cannot tell your own `app.onError` from Hono's default one, so a handler that answered is still filed unhandled. Your `app.onError` handler is not touched. A Hono `HTTPException` is treated as control flow and is not reported.

## Options

`launch(appToken, options)` accepts the SDK launch options. The most relevant ones on a server:

- `instrumentIncomingRequests`: auto-instrument incoming HTTP requests (default `true`).
- `captureLocalVariables`: attach local variables to the crash frames of reported errors (default `false`).
- `captureSourceContext`: attach source lines around crash frames (default `false`).
- `detectHangs`: report event-loop hangs (default `true`).
- `profiling`: rolling CPU profiling (default `false`).

Adapter options, passed as the second argument of `setupHono`:

- `user`: `(c) => string | undefined`, the end-user identity for reports. Off by default.
- `shouldReport`: `(err) => boolean`, override which errors are reported.

This package installs `@bugsee/bugsee` for you and re-exports everything from its Node entry, so you do not install or import it separately.

## CPU profiling header

The browser CPU profiler (`profiling: true` in the client options) only works when the page is served with `Document-Policy: js-profiling`; otherwise the browser refuses the `Profiler` constructor and the SDK reports one error and leaves profiling off. `setupHono(app, { jsProfilingDocumentPolicy: true })` (or `bugseeHono({ ... })`) sets the header on HTML responses after the route has run; a response with immutable headers (one returned from `fetch()`) is replaced by an equivalent copy that carries it. Only boolean `true` turns it on (any other value stays off and is reported to `onError`). It is off by default: the header is never added unless you ask. It is appended to a `Document-Policy` the response already has, never overwriting it (an existing `js-profiling` member, including `js-profiling=?0`, is kept as written), and goes on HTML documents only, not on JSON, assets or redirects.

## Links

- Repository: https://github.com/bugsee/bugsee-javascript/tree/main/packages/hono
- Bugsee: https://bugsee.com

## License

MIT. See the LICENSE file.
