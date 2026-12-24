# @bugsee/nestjs

NestJS adapter for the Bugsee SDK: per-request context, `http.server` tracing and error reporting for NestJS apps, on both the Express and Fastify platforms.

Part of the Bugsee JavaScript SDK (public beta, 0.1.0-beta.x).

Install this package directly in NestJS apps, on its own: it depends on `@bugsee/bugsee` and re-exports it, so `launch()` and the adapter API come from this one package. On Bun, also install `@bugsee/bugsee` and import `launch` from `@bugsee/bugsee/bun` (the Bun build, with performance monitoring), while `setup*` still comes from this package.

## Install

```sh
npm install @bugsee/nestjs
# or
pnpm add @bugsee/nestjs
# or
yarn add @bugsee/nestjs
```

Requires Node.js 18 or newer (Nest 12 itself requires Node.js 20 or newer). Peer dependencies: `@nestjs/common` and `@nestjs/core` (`^9 || ^10 || ^11 || ^12`), and `rxjs` (`^7`).

## Usage

Call `launch()` as early as possible, at the top of your server entry. On a server it returns the client directly. Then pass your app to `setupNest`.

```ts
// server.ts (Node.js)
import { launch, setupNest } from "@bugsee/nestjs";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";

launch("YOUR_APP_TOKEN");

const app = await NestFactory.create(AppModule);
setupNest(app);
await app.listen(3000);
```

On Bun, import `launch` from the umbrella Bun entry instead (the rest of the file is unchanged):

```ts
// server.ts (Bun)
import { launch } from "@bugsee/bugsee/bun";
import { setupNest } from "@bugsee/nestjs";
```

## What it does

`setupNest` installs a context middleware (opens a per-request context) and, by default, a global interceptor that starts an `http.server` transaction, continues an inbound W3C `traceparent`, and reports a thrown error before re-throwing it untouched, so Nest's own exception filters still format the response.

## Choosing the error-capture seam

Pick where errors are caught with the `errorCapture` option:

| `errorCapture` | Catches | Notes |
| --- | --- | --- |
| `'interceptor'` (default) | route handlers, services, pipes | Report and re-throw. Never conflicts with your own filter. Does not see errors thrown in guards. |
| `'filter'` | also guards | A global `ExceptionFilter`. Being a catch-all, it can collide with your own global filter. |
| `'both'` | everything above | Interceptor and filter, deduplicated so an error is reported once. |

```ts
setupNest(app, { errorCapture: "both" });
```

If you already have your own global exception filter, decorate its `catch` method instead of using `'filter'` or `'both'`:

```ts
import { BugseeExceptionCaptured } from "@bugsee/nestjs";

@Catch()
export class MyFilter extends BaseExceptionFilter {
  @BugseeExceptionCaptured()
  catch(exception: unknown, host: ArgumentsHost) {
    /* your handling */
  }
}
```

Your filter is a recovery path the SDK can see through the decorator: the report is filed once your `catch` has settled, `handled: true` if it returned (or resolved) and `handled: false` if it threw (or rejected). That verdict only applies when no other seam filed the error first. The default `'interceptor'` runs before any filter, so with `setupNest(app)` an error thrown in a route handler, service or pipe is already filed as `handled: false` (never a crash) and the client keeps one report per error. A guard error never reaches the interceptor, so your filter's verdict does count for it. The report is filed after your filter settles, so a filter that never settles (or exits the process) files nothing. To have your filter's verdict count, wire `createBugseeMiddleware()` and your decorated filter yourself instead of `setupNest`.

By default a Nest `HttpException` (4xx and 5xx, deliberate control flow) is not reported.

## Options

`launch(appToken, options)` accepts the SDK launch options. The most relevant ones on a server:

- `instrumentIncomingRequests`: auto-instrument incoming HTTP requests (default `true`).
- `captureLocalVariables`: attach local variables to the crash frames of reported errors (default `false`).
- `captureSourceContext`: attach source lines around crash frames (default `false`).
- `detectHangs`: report event-loop hangs (default `true`).
- `profiling`: rolling CPU profiling (default `false`).

Adapter options, passed as the second argument of `setupNest`:

- `errorCapture`: `'interceptor'` (default), `'filter'` or `'both'`.
- `user`: `(req) => string | undefined`, the end-user identity for reports. Off by default.
- `shouldReport`: `(err) => boolean`, override which errors are reported.

This package installs `@bugsee/bugsee` for you and re-exports everything from its Node entry, so you do not install or import it separately.

## CPU profiling header

The browser CPU profiler (`profiling: true` in the client options) only works when the page is served with `Document-Policy: js-profiling`; otherwise the browser refuses the `Profiler` constructor and the SDK reports one error and leaves profiling off. `setupNest(app, { jsProfilingDocumentPolicy: true })` (or `createBugseeMiddleware({ jsProfilingDocumentPolicy: true })`) adds the header to HTML responses on both the Express and the Fastify platform. Only boolean `true` turns it on (any other value stays off and is reported to `onError`). It is off by default: the header is never added unless you ask. It is appended to a `Document-Policy` the response already has, never overwriting it (an existing `js-profiling` member, including `js-profiling=?0`, is kept as written), and goes on HTML documents only, not on JSON, assets or redirects.

## Links

- Repository: https://github.com/bugsee/bugsee-javascript/tree/main/packages/nestjs
- Bugsee: https://bugsee.com

## License

MIT. See the LICENSE file.
