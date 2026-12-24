# @bugsee/fastify

Fastify adapter for the Bugsee SDK: per-request context, `http.server` tracing and error reporting for Fastify apps on Node.js and Bun.

Part of the Bugsee JavaScript SDK (public beta, 0.1.0-beta.x).

Install this package directly in Fastify apps, on its own: it depends on `@bugsee/bugsee` and re-exports it, so `launch()` and the adapter API come from this one package. On Bun, also install `@bugsee/bugsee` and import `launch` from `@bugsee/bugsee/bun` (the Bun build, with performance monitoring), while `setup*` still comes from this package.

## Install

```sh
npm install @bugsee/fastify
# or
pnpm add @bugsee/fastify
# or
yarn add @bugsee/fastify
```

Requires Node.js 18 or newer. No peer dependency is declared: the adapter only uses the shape of your `fastify` instance.

## Usage

Call `launch()` as early as possible, at the top of your server entry. On a server it returns the client directly. Then pass your app to `setupFastify`.

```ts
// server.ts (Node.js)
import { launch, setupFastify } from "@bugsee/fastify";
import Fastify from "fastify";

launch("YOUR_APP_TOKEN");

const app = Fastify();
setupFastify(app);
// ... your routes ...
await app.listen({ port: 3000 });
```

On Bun, import `launch` from the umbrella Bun entry instead (the rest of the file is unchanged):

```ts
// server.ts (Bun)
import { launch } from "@bugsee/bugsee/bun";
import { setupFastify } from "@bugsee/fastify";
```

## What it does

`setupFastify` installs lifecycle hooks that cover the whole app:

- `onRequest` opens a per-request context, continues an inbound W3C `traceparent` and starts an `http.server` transaction.
- `onError` reports a route error with the request context merged in. It is `handled: false` (never a crash) unless your app installed its own `setErrorHandler`, which counts as a recovery path and files it `handled: true`. A handler set on a single route (the route's own `errorHandler` option) is not detected: that error stays `handled: false`. Fastify runs this hook before your handler, so the SDK decides by whether a custom handler exists, not by what it returns.
- `onResponse` finishes the transaction with the route pattern and status.
- `onRequestAbort` finishes it as cancelled when the client aborts.

Call it on the root Fastify instance. Fastify hooks are encapsulated per scope, so they cover that instance and its child plugins. Order relative to your routes does not matter.

## Options

`launch(appToken, options)` accepts the SDK launch options. The most relevant ones on a server:

- `instrumentIncomingRequests`: auto-instrument incoming HTTP requests (default `true`).
- `captureLocalVariables`: attach local variables to the crash frames of reported errors (default `false`).
- `captureSourceContext`: attach source lines around crash frames (default `false`).
- `detectHangs`: report event-loop hangs (default `true`).
- `profiling`: rolling CPU profiling (default `false`).

Adapter options, passed as the second argument of `setupFastify`:

- `user`: `(req) => string | undefined`, the end-user identity for reports. Off by default.
- `shouldReport`: `(err) => boolean`, override which errors are reported.

This package installs `@bugsee/bugsee` for you and re-exports everything from its Node entry, so you do not install or import it separately.

## CPU profiling header

The browser CPU profiler (`profiling: true` in the client options) only works when the page is served with `Document-Policy: js-profiling`; otherwise the browser refuses the `Profiler` constructor and the SDK reports one error and leaves profiling off. `setupFastify(app, { jsProfilingDocumentPolicy: true })` adds an `onSend` hook that sets the header on HTML replies. Only boolean `true` turns it on (any other value stays off and is reported to `onError`). It is off by default: the header is never added unless you ask. It is appended to a `Document-Policy` the response already has, never overwriting it (an existing `js-profiling` member, including `js-profiling=?0`, is kept as written), and goes on HTML documents only, not on JSON, assets or redirects.

## Links

- Repository: https://github.com/bugsee/bugsee-javascript/tree/main/packages/fastify
- Bugsee: https://bugsee.com

## License

MIT. See the LICENSE file.
