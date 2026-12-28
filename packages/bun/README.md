# @bugsee/bun

The Bugsee SDK for Bun: crash and error capture, console and network capture, incoming `Bun.serve` request instrumentation, and on-disk capture with crash recovery.

Part of the Bugsee JavaScript SDK (public beta, 0.1.0-beta.x).

Install this package directly in Bun projects. It runs the same pipeline as `@bugsee/node` and only changes how the runtime is identified in reports (`bun` and its version).

## Install

```sh
bun add @bugsee/bun
```

Also works with `npm install @bugsee/bun` and `pnpm add @bugsee/bun`. The SDK is tested on Bun 1.3.

## Usage

Call `launch()` at the top of your entry file. It returns the client directly (not a `Promise`).

```ts
import { launch } from '@bugsee/bun';

const bugsee = launch('YOUR_APP_TOKEN', { appVersion: '1.0.0' });
```

## Options

`launch(appToken, options)` accepts the same options as `@bugsee/node`. Common ones:

- `appVersion`, `appBuild`, `appId`: identify your release in reports.
- `captureLogs`, `captureNetwork`, `captureNetworkBodies`: capture streams, all on by default.
- `maxRecordingTime`: rolling recording window in seconds (default 60).
- `dataDir`: where the on-disk capture buffer lives (default `<os tmpdir>/bugsee`).
- `detectHangs`: event-loop hang detection.
- `profiling`: attach a rolling CPU profile to reports (off by default). On Bun it samples every 10 ms (`profilingSamplingIntervalMicros` overrides) in 15 s chunks, because Bun's profiler stop blocks the event loop in proportion to the samples taken; a report still covers the whole `maxRecordingTime` window (within the retained-sample/node backstop).

- `instrumentIncomingRequests`: automatic `Bun.serve` request instrumentation (on by default).

Local-variable capture (`captureLocalVariables`) is always off on Bun, because the runtime does not provide the debugger API it needs.

An uncaught exception or an unhandled rejection ends the process with the same exit code as without the SDK. Bun handles a rejection that nothing else is waiting on after its event loop has drained, and ends the process at once: that report cannot be uploaded before the exit, and is sent by the next launch (this needs disk capture, the default).

## Flood control (`limitDetectedReports`)

As in `@bugsee/node`: uncaught exceptions, unhandled rejections and HTTP errors (with `detectHttpErrors`) are detected reports; the first report that ends the process is never limited. Detected reports are flood-controlled by default; your own `logException`, a bug report and `upload()` never are (the errors a framework adapter or a server adapter reports for you, an error hook or a request error, are detected reports and are limited). With `limitDetectedReports: false` adapter reports are not flood-controlled, but they share the application's `logException` storm guard (they can use up its allowance). An error flood control dropped from an adapter stays quiet for the window `error` of the same object (one incident); the first report that ends a Node process is still filed. At most 5 reports of one signature (same report type, exception name, reason and first application frame, through the cause chain) in any 10 minutes, and at most 100 detected reports in any hour (both sliding windows). A budget is spent only by a report that is really sent (one your `before` handler vetoes costs nothing). Drops are counted: the first drop of each kind is reported once through `onError`, and the next detected report that is sent carries `Not sent (flood control): N ...` lines in its description. `relaunch()` starts every budget over. As in `@bugsee/node`, the budgets belong to one client in one process. Flood control bounds what one process sends, not how many issues reports make: the same error in many processes is kept to one issue by its stable grouping location (no per-load query, fragment or blob id in a frame's file), not by these budgets. An invalid value keeps flood control on and is reported through `onError`; an invalid field keeps that field's default.

```ts
launch(appToken, {
  limitDetectedReports: { perSignature: 10, perSignatureWindowMs: 60_000, maxReports: 500, maxReportsWindowMs: 3_600_000 },
});
launch(appToken, { limitDetectedReports: false }); // detected reports are not limited at all
```

## Links

- Repository: https://github.com/bugsee/bugsee-javascript/tree/main/packages/bun
- Bugsee: https://bugsee.com

## License

MIT. See the LICENSE file.
