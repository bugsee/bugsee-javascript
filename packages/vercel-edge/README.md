# @bugsee/vercel-edge

The Bugsee SDK for Vercel Edge Functions and other edge isolate runtimes built on Web APIs only (`fetch`, `Request`, `Response`, `crypto.subtle`; no `node:*`).

Part of the Bugsee JavaScript SDK (public beta, 0.1.0-beta.x).

Install this package directly for standalone Vercel Edge functions. On Cloudflare Workers use `@bugsee/cloudflare`, which builds on this package. In a Next.js app use `@bugsee/nextjs`, which dispatches to this package on the Edge runtime for you.

Capture is incident-driven. Data is buffered in memory and uploaded only when an incident happens (a handled `logException`, a thrown handler error, or an unhandled rejection). A clean request uploads nothing.

## Install

```sh
npm install @bugsee/vercel-edge
# or
pnpm add @bugsee/vercel-edge
# or
yarn add @bugsee/vercel-edge
```

## Usage

```ts
// api/edge.ts
import { launch, withBugseeFetch } from '@bugsee/vercel-edge';

const bugsee = launch(process.env.BUGSEE_APP_TOKEN!);

export default {
  fetch: withBugseeFetch(bugsee, async (request: Request) => {
    // ... your handler ...
    return new Response('ok');
  }),
};
```

`launch()` returns the client directly (not a `Promise`). `withBugseeFetch` runs each request in its own Bugsee context, captures any error your handler throws and rethrows it (the platform still produces its error response), and flushes the upload through `waitUntil`, because an edge isolate freezes as soon as the response is returned. On Vercel Edge `waitUntil` is found automatically; elsewhere it is read from the `ctx` argument.

### Errors a framework swallows

`withBugseeFetch` only sees errors that propagate out of your handler. A framework that turns a throw into a response (Hono's `app.onError`, for one) hides it, so call `captureEdgeError(error)` from the framework's error hook. It reports inside the active request context, is a no-op when no client is launched, and never throws. It files an unhandled error (never a crash); pass `recovered: true` when your own handler produced the response (filed handled), and `callSiteStack` (from `captureEdgeCallSite(hook)`, taken synchronously) when the report is filed after an async handler settles. On Cloudflare, `@bugsee/cloudflare` ships `honoOnError()` built on it.

## Options

`launch(appToken, options)` accepts, among others:

- `appVersion`, `appBuild`, `appId`: identify your release in reports.
- `captureLogs`, `captureNetwork`, `captureNetworkBodies`: capture streams, on by default.
- `maxDataSize`: size of the in-memory capture buffer in megabytes.
- `maxTenantPartitions`: number of per-tenant capture partitions, used when one isolate serves several tenants.

## App version and build

Reports carry the version and build of your app. The most direct way is to pass them to `launch`:

```ts
launch('<app-token>', { appVersion: '2.4.1', appBuild: '381' });
```

Bugsee can also pick them up at build time. The Bugsee Vite and webpack plugins inject the constants `__BUGSEE_APP_VERSION__` and `__BUGSEE_APP_BUILD__` automatically when you give `appVersion` and `appBuild` to the plugin, or when `BUGSEE_APP_VERSION` and `BUGSEE_APP_BUILD` are set in the build environment. You can also define those two constants yourself in your bundler, or set `__BUGSEE_APP_VERSION__` and `__BUGSEE_APP_BUILD__` as globals before launching. At runtime the process environment is read as well: `BUGSEE_APP_VERSION` and `BUGSEE_APP_BUILD` (blank values are ignored) apply below the build-time constants. Options passed to `launch` always win over the build-time values.

If no version can be found, Bugsee logs a single warning to the console and reports the version as `0.0.0` and the build as `0`.

On Vercel, if no build is given by an option, a build-time constant or `BUGSEE_APP_BUILD`, the deployed commit (`VERCEL_GIT_COMMIT_SHA`) is used as the build.

## Flood control (`limitDetectedReports`)

Detected reports are the ones the SDK detects itself (an unhandled rejection, an HTTP error with `detectHttpErrors`); the budgets belong to the isolate's client. Detected reports are flood-controlled by default; your own `logException`, a bug report and `upload()` never are (the errors a framework adapter or a server adapter reports for you, an error hook or a request error, are detected reports and are limited). With `limitDetectedReports: false` adapter reports are not flood-controlled, but they share the application's `logException` storm guard (they can use up its allowance). An error flood control dropped from an adapter stays quiet for the window `error` of the same object (one incident); the first report that ends a Node process is still filed. At most 5 reports of one signature (same report type, exception name, reason and first application frame, through the cause chain) in any 10 minutes, and at most 100 detected reports in any hour (both sliding windows). A budget is spent only by a report that is really sent (one your `before` handler vetoes costs nothing). Drops are counted: the first drop of each kind is reported once through `onError`, and the next detected report that is sent carries `Not sent (flood control): N ...` lines in its description. `relaunch()` starts every budget over. An invalid value keeps flood control on and is reported through `onError`; an invalid field keeps that field's default.

**`launch()` during `relaunch()`.** `relaunch()` stops the client (up to 5 s of draining) and then launches with its options. A plain `launch()` made in that window is ignored and its options are dropped; the relaunch's options apply (Android refuses such a launch too). `launch()` is synchronous and cannot wait, so it returns the client being stopped, which will NOT record (`logException()` and `upload()` on it are dropped), and tells `onError` ("`launch()` was called while `relaunch()` is replacing the client"). Use the client `relaunch()` resolves to.

```ts
launch(appToken, {
  limitDetectedReports: { perSignature: 10, perSignatureWindowMs: 60_000, maxReports: 500, maxReportsWindowMs: 3_600_000 },
});
launch(appToken, { limitDetectedReports: false }); // detected reports are not limited at all
```

## Links

- Repository: https://github.com/bugsee/bugsee-javascript/tree/main/packages/vercel-edge
- Bugsee: https://bugsee.com

## License

MIT. See the LICENSE file.
