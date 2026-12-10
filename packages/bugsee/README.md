# @bugsee/bugsee

The Bugsee JavaScript SDK: one package that captures crashes, errors, logs, network traffic and (in the browser) session replay in any JavaScript runtime, and uploads them to Bugsee as bug and crash reports.

Part of the Bugsee JavaScript SDK (public beta, 0.1.0-beta.x).

This is the main entry point. Install it directly. It resolves to the right build for your runtime through package `exports` conditions (browser, Node.js, Bun, Cloudflare Workers, Vercel Edge, Web Workers), and it turns on performance monitoring (web vitals and transactions) by default.

## Install

```sh
npm install @bugsee/bugsee
# or
pnpm add @bugsee/bugsee
# or
yarn add @bugsee/bugsee
```

Node.js 18 or newer for server use. Framework integrations (React, Vue, Express, Next.js and others) are separate packages that you install next to this one; see the table below.

## Usage

Call `launch()` as early as possible, ideally at the top of your entry module. Get the app token from your application in the Bugsee dashboard.

```ts
import { launch } from '@bugsee/bugsee';

launch('YOUR_APP_TOKEN');
```

A missing app token never crashes your app. `launch(process.env.BUGSEE_APP_TOKEN)` with the variable unset (`undefined`), or an empty, whitespace-only or non-string token, reports one clear error ("Bugsee: the app token is missing ...") through your `onError` option (or `console.warn` when you gave none) and returns a disabled client: nothing is captured or uploaded, every method is safe to call, and a later `launch()` with a valid token still works.

In the browser `launch()` returns a `Promise` of the client (await it only if you need the client right away). On a server it returns the client directly.

```ts
const bugsee = await launch('YOUR_APP_TOKEN', { appVersion: '1.4.2' }); // browser

// later, anywhere
bugsee.addBreadcrumb({ message: 'checkout started' });
bugsee.logException(new Error('payment failed'));
```

`logException()` returns a promise. In a client that uploads itself (browser, Node, Bun, Electron main, worker, edge) it settles when this call's upload does (delivered, or its retries used up), not when the report is queued. If the collector cannot be reached, the SDK retries with back-off of about 10 s, 20 s and 40 s, so the promise resolves `{ ok: false }` after about 70 s or longer: each request can itself take up to 30 s to time out, and a failure at the upload step adds its own back-off. `{ ok: false }` is not always the end of the report: where a durable queue keeps a copy (Node, Bun and the browser by default), the result carries `retained: true` and, unless the failure is also `permanent: true` (the collector refused it for good), `LifecycleEvents.ReportUploadFailedWithFutureRetry` fires and the next launch uploads the staged report, so do not call `logException` again for the same error. A retained but permanent failure fires `LifecycleEvents.ReportUploadFailed` instead and is not retried. Edge has no durable queue, so there the report is gone. That is by design. Do not `await` it on a path a user is waiting on (an error handler, a request, a navigation); call it without awaiting, or race it against your own timeout. The same applies to `upload()` and to the `send()` of `prepareUpload()`.

- **Electron renderer and WebView.** A renderer settles once the report is handed to the main process. Before the session handshake it holds the report and resolves `{ ok: false }` after up to 10 s from the first held report, or at once if more than 10 are held. A WebView settles once the report is handed to the native host.
- **`stop(timeout)` and `flush(timeout)`.** A bounded `await bugsee.stop(timeout)` returns `false` at its deadline and then stops further retries; it does not abort a request already on the wire, so do not exit the process straight after it if a request may still be in flight. The `logException()` promise settles after that, once any attempt on the wire has finished (at once for a refused connection, up to the 30 s request timeout for a hanging one). `flush(timeout)` only bounds your own wait and does not stop the retries.
- **Seeing a failure.** Read the resolved result, or pass a `setLifecycleEventsListener` listener (or the `lifecycleEventsListener` launch option) and watch for `LifecycleEvents.ReportUploadFailed` (final) and `LifecycleEvents.ReportUploadFailedWithFutureRetry` (a retained, non-permanent failure that a later launch retries) (both exported from `@bugsee/bugsee`). In a client that uploads itself the final failure is not reported through `onError`, apart from the collector disabling the SDK (reported once) and storage errors (a bundle or marker that could not be stored). An Electron renderer or a WebView fires neither event; a renderer tells `onError` about a handshake that never came and about a report it dropped.

## Which package for which runtime

| Where your code runs | Install | Launch from |
| --- | --- | --- |
| Browser, Node.js | `@bugsee/bugsee` | `@bugsee/bugsee` |
| Bun | `@bugsee/bugsee` | `@bugsee/bugsee` (resolves to the Bun build) |
| Electron | `@bugsee/electron` | `@bugsee/electron/main`, `/preload`, `/renderer` |
| Cloudflare Workers | `@bugsee/cloudflare` | `@bugsee/cloudflare` |
| Vercel Edge | `@bugsee/vercel-edge` | `@bugsee/vercel-edge` |
| Web Worker, Service Worker | `@bugsee/webworker` | `@bugsee/webworker` |
| React, Preact, Vue, Angular, Svelte, Solid | `@bugsee/react`, `@bugsee/vue`, `@bugsee/angular`, `@bugsee/svelte` or `@bugsee/solid` alone (it includes `@bugsee/bugsee`) | the adapter package |
| Next.js, Nuxt, Remix, SvelteKit, Astro | `@bugsee/nextjs`, `@bugsee/nuxt`, `@bugsee/remix`, `@bugsee/sveltekit`, `@bugsee/astro` | the adapter package |
| Express, Fastify, NestJS, Hono, Koa, hapi, Elysia | `@bugsee/express`, `@bugsee/fastify`, `@bugsee/nestjs`, `@bugsee/hono`, `@bugsee/koa`, `@bugsee/hapi` or `@bugsee/elysia` alone (it includes `@bugsee/bugsee`; on Bun also install `@bugsee/bugsee`) | the adapter package (on Bun, `launch` from `@bugsee/bugsee/bun`) |

The umbrella also ships explicit subpath entries (`@bugsee/bugsee/node`, `/bun`, `/workerd`, `/edge-light`, `/worker`) for tools that do not honor `exports` conditions.

`@bugsee/browser` and `@bugsee/node` are the platform builds this package wraps. You do not need to install them.

## Options

`launch(appToken, options)` takes an optional options object. Common options:

- `appVersion`, `appBuild`, `appId`: identify your release in reports.
- `captureLogs`, `captureNetwork`, `captureNetworkBodies`: turn capture streams on or off (all default to `true`).
- `maxRecordingTime`: rolling recording window in seconds (default 60).
- `replay` (browser): session replay, on by default; pass `false` to disable.
- `performanceMonitoring`: web vitals and performance transactions, on by default; pass `false` to disable.
- `dataDir` (server runtimes): directory for the on-disk capture buffer (default `<os tmpdir>/bugsee`).

The full list is available as TypeScript types (`BugseeLaunchOptionsWithPerformance` in the browser, `BugseeNodeLaunchOptions` on Node.js).

## Links

- Repository: https://github.com/bugsee/bugsee-javascript/tree/main/packages/bugsee
- Bugsee: https://bugsee.com

## License

MIT. See the LICENSE file.
