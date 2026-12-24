# @bugsee/express

Express adapter for the Bugsee SDK: per-request context, `http.server` tracing and error reporting for Express apps on Node.js and Bun.

Part of the Bugsee JavaScript SDK (public beta, 0.1.0-beta.x).

Install this package directly in Express apps, on its own: it depends on `@bugsee/bugsee` and re-exports it, so `launch()` and the adapter API come from this one package. On Bun, also install `@bugsee/bugsee` and import `launch` from `@bugsee/bugsee/bun` (the Bun build, with performance monitoring), while `setup*` still comes from this package.

## Install

```sh
npm install @bugsee/express
# or
pnpm add @bugsee/express
# or
yarn add @bugsee/express
```

Requires Node.js 18 or newer. No peer dependency is declared: the adapter only uses the shape of your `express` app.

## Usage

Call `launch()` as early as possible, at the top of your server entry. On a server it returns the client directly. Then pass your app to `setupExpress`.

```ts
// server.ts (Node.js)
import { launch, setupExpress } from "@bugsee/express";
import express from "express";

launch("YOUR_APP_TOKEN");

const app = express();
setupExpress(app);
// ... your routes ...
app.listen(3000);
```

On Bun, import `launch` from the umbrella Bun entry instead (the rest of the file is unchanged):

```ts
// server.ts (Bun)
import { launch } from "@bugsee/bugsee/bun";
import { setupExpress } from "@bugsee/express";
```

`setupExpress` installs the request middleware immediately. It appends the error handler on the first request, by which point your routes are registered, so it lands last.

If you have your own error-response middleware, place Bugsee's handler explicitly before yours:

```ts
import { setupExpress, setupExpressErrorHandler } from "@bugsee/express";

setupExpress(app, { autoErrorHandler: false });
// ... your routes ...
setupExpressErrorHandler(app); // reports, then calls next(err)
app.use((err, req, res, next) => {
  /* your error response */
});
```

The two middlewares are also exported as `requestHandler()` (mount first) and `errorHandler()` (mount after your routes) for full control over placement.

## What it does

- Opens a per-request context, so anything reported inside a route is attributed to that request and stays isolated across concurrent requests.
- Continues an inbound W3C `traceparent` and records an `http.server` transaction named after the route pattern.
- Reports unhandled route errors with the request context merged in, then re-throws them through `next(err)`. The report is `handled: false` (never a crash): the SDK does not inspect the error middleware you chain after ours, and Express's default 500 is not a recovery.
- With no SDK launched, the middleware is a transparent no-op.

## Options

`launch(appToken, options)` accepts the SDK launch options. The most relevant ones on a server:

- `instrumentIncomingRequests`: auto-instrument incoming HTTP requests (default `true`).
- `captureLocalVariables`: attach local variables to the crash frames of reported errors (default `false`).
- `captureSourceContext`: attach source lines around crash frames (default `false`).
- `detectHangs`: report event-loop hangs (default `true`).
- `profiling`: rolling CPU profiling (default `false`).

Adapter options, passed as the second argument of `setupExpress`:

- `user`: `(req) => string | undefined`, the end-user identity for reports. Off by default.
- `shouldReport`: `(err) => boolean`, override which errors are reported. By default errors with no status or a 5xx status are reported and 4xx are skipped.
- `autoErrorHandler`: set `false` to place the error handler yourself.

This package installs `@bugsee/bugsee` for you and re-exports everything from its Node entry, so you do not install or import it separately.

## CPU profiling header

The browser CPU profiler (`profiling: true` in the client options) only works when the page is served with `Document-Policy: js-profiling`; otherwise the browser refuses the `Profiler` constructor and the SDK reports one error and leaves profiling off. `requestHandler({ jsProfilingDocumentPolicy: true })` (or `setupExpress(app, { jsProfilingDocumentPolicy: true })`) wraps each response's `writeHead`, so the header is added when the headers go out and the response turns out to be an HTML document (`res.send`, `res.render`, a stream, the default error page). Only boolean `true` turns it on (any other value stays off and is reported to `onError`). It is off by default: the header is never added unless you ask. It is appended to a `Document-Policy` the response already has, never overwriting it (an existing `js-profiling` member, including `js-profiling=?0`, is kept as written), and goes on HTML documents only, not on JSON, assets or redirects.

## Links

- Repository: https://github.com/bugsee/bugsee-javascript/tree/main/packages/express
- Bugsee: https://bugsee.com

## License

MIT. See the LICENSE file.
