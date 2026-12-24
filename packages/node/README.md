# @bugsee/node

The Node.js platform build of the Bugsee JavaScript SDK: uncaught-exception and unhandled-rejection capture, console and `node:http` capture, incoming-request instrumentation, on-disk capture with crash recovery, and optional event-loop hang detection and CPU profiling.

Part of the Bugsee JavaScript SDK (public beta, 0.1.0-beta.x).

This is an internal building block of the Bugsee SDK, not intended to be installed directly. Install `@bugsee/bugsee` instead. It selects this build automatically on Node.js and adds performance monitoring, trace propagation and OpenTelemetry on top of it.

The backend adapters (`@bugsee/express`, `@bugsee/fastify`, `@bugsee/nestjs`, `@bugsee/hono`, `@bugsee/koa`, `@bugsee/hapi`, `@bugsee/elysia`), the Next.js and other meta-framework adapters, `@bugsee/bun` and `@bugsee/electron` also build on it. Requires Node.js 18 or newer.

What it contains:

- `launch(appToken, options)` and `launchCore`, the Node composition root (`launch` returns the client synchronously).
- Wiring of the `node:http` transport, the file-backed capture store and the durable bundle queue.
- Detection providers, environment and system-metrics collection, and the per-request context store.

## App version and build

Reports show which version of your app produced them. You normally do not have to set it: at launch the SDK looks for the version and build in this order and uses the first usable value for each.

1. The `appVersion` and `appBuild` launch options. These always win.
2. Values injected at build time (`__BUGSEE_APP_VERSION__` and `__BUGSEE_APP_BUILD__`).
3. The `appIdentitySource` launch option, a function returning `{ version?, build? }`. Use it when something else in your host knows the version.
4. For the version: the `BUGSEE_APP_VERSION` environment variable, then the `version` field of the nearest `package.json`, searched upward from `appRoot` (or the working directory), up to 12 levels. The nearest `package.json` wins: if it has no usable version, there is no version (a parent or workspace version is not adopted). Blank values are ignored. `npm_package_version` is not used: it names the package whose script started the process and is inherited by child processes, so a workspace-root `npm start` would report the root's version instead of the app's (and disagree with the version the bundler plugins label source maps with).
5. For the build: the `BUGSEE_APP_BUILD` environment variable, then the commit variable of your CI or host, tried in this order: `GITHUB_SHA`, `VERCEL_GIT_COMMIT_SHA`, `CI_COMMIT_SHA`, `CIRCLE_SHA1`, `BUILDKITE_COMMIT`, `SOURCE_VERSION`, `RENDER_GIT_COMMIT`, `COMMIT_REF`, `CF_PAGES_COMMIT_SHA`, `GIT_COMMIT`.

Detection runs once, at launch. If no version is found, reports show `0.0.0` and a single warning is printed; set `appVersion` or `BUGSEE_APP_VERSION`, or give your `package.json` a version, to fix it.

## Flood control (`limitDetectedReports`)

Detected reports are the ones the SDK detects itself: uncaught exceptions, unhandled rejections and HTTP errors (with `detectHttpErrors`). The first report that ends the process and a hang are never limited. Detected reports are flood-controlled by default; your own `logException`, a bug report and `upload()` never are (the errors a framework adapter or a server adapter reports for you, an error hook or a request error, are detected reports and are limited). With `limitDetectedReports: false` adapter reports are not flood-controlled, but they share the application's `logException` storm guard (they can use up its allowance). An error flood control dropped from an adapter stays quiet for the window `error` of the same object (one incident); the first report that ends a Node process is still filed. At most 5 reports of one signature (same report type, exception name, reason and first application frame, through the cause chain) in any 10 minutes, and at most 100 detected reports in any hour (both sliding windows). A budget is spent only by a report that is really sent (one your `before` handler vetoes costs nothing). Drops are counted: the first drop of each kind is reported once through `onError`, and the next detected report that is sent carries `Not sent (flood control): N ...` lines in its description. `relaunch()` starts every budget over. The budgets belong to one client: they last as long as it does in its process (a restarted process starts them over), and a worker thread or process that launches its own client has its own. Flood control bounds what one process sends, not how many issues reports make: the same error in many processes is kept to one issue by its stable grouping location (no per-load query, fragment or blob id in a frame's file), not by these budgets. An invalid value keeps flood control on and is reported through `onError`; an invalid field keeps that field's default.

**`launch()` during `relaunch()`.** `relaunch()` stops the client (up to 5 s of draining) and then launches with its options. A plain `launch()` made in that window is ignored and its options are dropped; the relaunch's options apply (Android refuses such a launch too). `launch()` is synchronous and cannot wait, so it returns the client being stopped, which will NOT record (`logException()` and `upload()` on it are dropped), and tells `onError` ("`launch()` was called while `relaunch()` is replacing the client"). Use the client `relaunch()` resolves to.

```ts
launch(appToken, {
  limitDetectedReports: { perSignature: 10, perSignatureWindowMs: 60_000, maxReports: 500, maxReportsWindowMs: 3_600_000 },
});
launch(appToken, { limitDetectedReports: false }); // detected reports are not limited at all
```

## Custom CPU profiler (`cpuProfiler`)

With `profiling: true` the SDK keeps rolling V8 CPU profiles and attaches them to a report as `profile.json`. `cpuProfiler` replaces the built-in `node:inspector` profiler (advanced use and tests). Its `collect()` must return a V8 `.cpuprofile` with timestamped samples: `samples` and `timeDeltas` arrays, a `timeDeltas` entry for every sample. Retained chunks (60 s; 15 s on Bun) are merged by sample time, so a profile without them cannot be placed in the window. Samples without a time delta are left out of `profile.json` (there is no `profile.json` when none has one) and the first profile that breaks this contract since launch is reported through `onError` (later ones are not). Before the chunked retention, every profile was forwarded as the profiler returned it.

## Links

- Repository: https://github.com/bugsee/bugsee-javascript/tree/main/packages/node
- Bugsee: https://bugsee.com

## License

MIT. See the LICENSE file.
