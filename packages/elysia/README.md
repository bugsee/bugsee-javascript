# @bugsee/elysia

Elysia adapter for the Bugsee SDK: per-request context, `http.server` tracing and error reporting for Elysia apps on Bun and Node.js.

Part of the Bugsee JavaScript SDK (public beta, 0.1.0-beta.x).

Install this package directly in Elysia apps, on its own: it depends on `@bugsee/bugsee` and re-exports it, so `launch()` and the adapter API come from this one package. On Bun, also install `@bugsee/bugsee` and import `launch` from `@bugsee/bugsee/bun` (the Bun build, with performance monitoring), while `setup*` still comes from this package.

## Install

```sh
npm install @bugsee/elysia
# or
pnpm add @bugsee/elysia
# or
yarn add @bugsee/elysia
```

Requires Node.js 18 or newer where run on Node.js. No peer dependency is declared: the adapter only uses the shape of your `elysia` app.

## Usage

Call `launch()` as early as possible, at the top of your server entry. On a server it returns the client directly. Then pass your app to `setupElysia`.

```ts
// server.ts (Node.js)
import { launch, setupElysia } from "@bugsee/elysia";
import { Elysia } from "elysia";

launch("YOUR_APP_TOKEN");

const app = new Elysia();
setupElysia(app);
// ... your routes ...
```

On Bun, import `launch` from the umbrella Bun entry instead (the rest of the file is unchanged):

```ts
// server.ts (Bun)
import { launch } from "@bugsee/bugsee/bun";
import { setupElysia } from "@bugsee/elysia";
```

## What it does

Elysia hooks are additive, so `setupElysia` adds three without replacing yours:

- `onRequest` opens a per-request context, continues an inbound W3C `traceparent` and starts an `http.server` transaction.
- `onError` reports server errors (a plain throw or a 5xx status) and skips framework control flow such as `NOT_FOUND` and `VALIDATION`.
- `mapResponse` finishes the transaction without altering the response.

Register it on the Elysia instance that owns your routes, because hooks are scoped per instance. On Node.js, Elysia's `.listen` is not supported: use the fetch handler (`app.fetch`). On Bun the full server works.

## Options

`launch(appToken, options)` accepts the SDK launch options. The most relevant ones on a server:

- `instrumentIncomingRequests`: auto-instrument incoming HTTP requests (default `true`).
- `captureLocalVariables`: attach local variables to the crash frames of reported errors (default `false`).
- `captureSourceContext`: attach source lines around crash frames (default `false`).
- `detectHangs`: report event-loop hangs (default `true`).
- `profiling`: rolling CPU profiling (default `false`).

Adapter options, passed as the second argument of `setupElysia`:

- `user`: `(c) => string | undefined`, the end-user identity for reports. Off by default.
- `shouldReport`: `(err) => boolean`, override which errors are reported.

This package installs `@bugsee/bugsee` for you and re-exports everything from its Node entry, so you do not install or import it separately.

## CPU profiling header

The browser CPU profiler (`profiling: true` in the client options) only works when the page is served with `Document-Policy: js-profiling`; otherwise the browser refuses the `Profiler` constructor and the SDK reports one error and leaves profiling off. `setupElysia(app, { jsProfilingDocumentPolicy: true })` sets the header in a `mapResponse` hook, after every `onAfterHandle` (so a plugin such as `@elysiajs/html` has already set its type): on a returned HTML `Response` it is written on the response itself, and otherwise through `set.headers`. A returned `Response` with immutable headers (a proxied `fetch()` result) is passed through as it is, without the header (the adapter cannot replace it, and Elysia cannot merge extra headers into it). A route whose handler is a static value (`app.get('/', new Response(html))`) is not seen either: Elysia hands the hook the handler itself, so use a function handler for pages. Only boolean `true` turns it on (any other value stays off and is reported to `onError`). It is off by default: the header is never added unless you ask. It is appended to a `Document-Policy` the response already has, never overwriting it (an existing `js-profiling` member, including `js-profiling=?0`, is kept as written), and goes on HTML documents only, not on JSON, assets or redirects.

## Links

- Repository: https://github.com/bugsee/bugsee-javascript/tree/main/packages/elysia
- Bugsee: https://bugsee.com

## License

MIT. See the LICENSE file.
