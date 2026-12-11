# @bugsee/webworker

The Bugsee SDK for Web Workers (dedicated and shared) and Service Workers: console and network capture, and global error and unhandled-rejection reporting, in a worker context that has no DOM.

Part of the Bugsee JavaScript SDK (public beta, 0.1.0-beta.x).

Install this package directly, and call it from inside the worker script. Your page code keeps using `@bugsee/bugsee`; the worker needs its own launch because it is a separate JavaScript context.

## Install

```sh
npm install @bugsee/webworker
# or
pnpm add @bugsee/webworker
# or
yarn add @bugsee/webworker
```

## Usage

Web Worker. `launch()` returns the client directly (not a `Promise`):

```ts
// worker.ts
import { launch } from '@bugsee/webworker';

const bugsee = launch('YOUR_APP_TOKEN');
```

It captures console output, `fetch` and `WebSocket` traffic (also `XMLHttpRequest` in dedicated workers), and global `error` and `unhandledrejection` events on the worker.

Not captured, because a worker has no DOM: clicks, key presses, navigation, the view hierarchy and session replay.

## Service Workers

Pass `platformType: 'service-worker'`. A Service Worker is stopped when idle, so wrap event handlers with `withBugseeEvent`. It hands the upload to `event.waitUntil` so the worker stays alive until a report is sent.

```ts
// sw.ts
import { launch, withBugseeEvent } from '@bugsee/webworker';

const bugsee = launch('YOUR_APP_TOKEN', { platformType: 'service-worker' });

self.addEventListener(
  'fetch',
  withBugseeEvent(bugsee, (event) => {
    event.respondWith(fetch(event.request));
  }),
);
```

`withBugseeEvent` never changes your handler's outcome: your own error is rethrown, and SDK failures go to an optional third argument, `withBugseeEvent(bugsee, handler, (error) => console.debug(error))`.

## Options

- `platformType`: `'web-worker'` (default) or `'service-worker'`.
- `persist`: keep assembled report bundles in IndexedDB and re-upload any that a stopped worker left behind. Default `true` for Service Workers and `false` for Web Workers.
- `appVersion`, `appBuild`, `appId`: identify your release in reports.
- `captureLogs`, `captureNetwork`: capture streams, on by default.

## App version and build

Reports carry the version and build of your app. The most direct way is to pass them to `launch`:

```js
launch('<app-token>', { appVersion: '2.4.1', appBuild: '381' });
```

Bugsee can also pick them up at build time. The Bugsee Vite and webpack plugins inject the constants `__BUGSEE_APP_VERSION__` and `__BUGSEE_APP_BUILD__` automatically when you give `appVersion` and `appBuild` to the plugin, or when `BUGSEE_APP_VERSION` and `BUGSEE_APP_BUILD` are set in the build environment. You can also define those two constants yourself in your bundler, or set `__BUGSEE_APP_VERSION__` and `__BUGSEE_APP_BUILD__` as globals before launching (for example `self.__BUGSEE_APP_VERSION__ = '2.4.1'`). Options passed to `launch` always win over the build-time values.

If no version can be found, Bugsee logs a single warning to the console and reports the version as `0.0.0` and the build as `0`.

## Flood control (`limitDetectedReports`)

Detected reports are the ones the SDK detects itself in the worker: uncaught errors, unhandled rejections and HTTP errors (with `detectHttpErrors`). Detected reports are flood-controlled by default; your own `logException`, a bug report and `upload()` never are (the errors a framework adapter or a server adapter reports for you, an error hook or a request error, are detected reports and are limited). With `limitDetectedReports: false` adapter reports are not flood-controlled, but they share the application's `logException` storm guard (they can use up its allowance). An error flood control dropped from an adapter stays quiet for the window `error` of the same object (one incident); the first report that ends a Node process is still filed. At most 5 reports of one signature (same report type, exception name, reason and first application frame, through the cause chain) in any 10 minutes, and at most 100 detected reports in any hour (both sliding windows). A budget is spent only by a report that is really sent (one your `before` handler vetoes costs nothing). Drops are counted: the first drop of each kind is reported once through `onError`, and the next detected report that is sent carries `Not sent (flood control): N ...` lines in its description. `relaunch()` starts every budget over. The budgets belong to the worker's own client: a new worker (a page that loads again starts its workers again) starts them over. Flood control bounds what one worker sends, not how many issues reports make: the same error in many workers is kept to one issue by its stable grouping location (no per-load query, fragment or blob id in a frame's file), not by these budgets. An invalid value keeps flood control on and is reported through `onError`; an invalid field keeps that field's default.

**`launch()` during `relaunch()`.** `relaunch()` stops the client (up to 5 s of draining) and then launches with its options. A plain `launch()` made in that window is ignored and its options are dropped; the relaunch's options apply (Android refuses such a launch too). `launch()` is synchronous and cannot wait, so it returns the client being stopped, which will NOT record (`logException()` and `upload()` on it are dropped), and tells `onError` ("`launch()` was called while `relaunch()` is replacing the client"). Use the client `relaunch()` resolves to, or the umbrella package's static API.

```ts
launch(appToken, {
  limitDetectedReports: { perSignature: 10, perSignatureWindowMs: 60_000, maxReports: 500, maxReportsWindowMs: 3_600_000 },
});
launch(appToken, { limitDetectedReports: false }); // detected reports are not limited at all
```

## Links

- Repository: https://github.com/bugsee/bugsee-javascript/tree/main/packages/webworker
- Bugsee: https://bugsee.com

## License

MIT. See the LICENSE file.
