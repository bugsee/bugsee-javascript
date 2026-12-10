# @bugsee/webview

The JavaScript side of Bugsee for web content embedded in native app WebViews. It captures console output, network traffic, errors and user input inside the page and streams them across the WebView boundary to the Bugsee native SDK that hosts the WebView.

Part of the Bugsee JavaScript SDK (public beta, 0.1.0-beta.x).

This is an internal building block of the Bugsee SDK, not intended to be installed directly in your web app. The native Bugsee SDK for the host app ships this code and injects it into your WebViews for you, and the native side owns the session, the buffer and the upload. If you are building a normal website or web app, install `@bugsee/bugsee` instead.

What it contains:

- `launch(appToken, options)`, which opens a handshake with the native host and streams capture entries to it. It builds on `@bugsee/browser` capture and replaces the local store and upload pipeline with the host bridge.
- The bridge protocol and its JSON schema (`bridge-protocol.schema.json`, published with the package).
- Masking of secure areas of the page, which the native side applies to its own screen capture.

## Flood control (`limitDetectedReports`)

Detected reports are the ones the SDK detects itself in the page: uncaught errors, unhandled rejections and HTTP errors (with `detectHttpErrors`). Detected reports are flood-controlled by default; your own `logException`, a bug report and `upload()` never are (the errors a framework adapter or a server adapter reports for you, an error hook or a request error, are detected reports and are limited). With `limitDetectedReports: false` adapter reports are not flood-controlled, but they share the application's `logException` storm guard (they can use up its allowance). An error flood control dropped from an adapter stays quiet if the same object becomes a process-ending exception within the 10 s dedup window (the first-fatal exemption does not override it). At most 5 reports of one signature (same report type, exception name, reason and first application frame, through the cause chain) in any 10 minutes, and at most 100 detected reports in any hour (both sliding windows). A budget is spent only by a report that is really sent (one your `before` handler vetoes costs nothing). Drops are counted: the first drop of each kind is reported once through `onError`, and the next detected report that is sent carries `Not sent (flood control): N ...` lines in its description. The WebView SDK has no `relaunch()`: the budgets belong to one page load, so a navigation or a reload of the page in the WebView starts them over. Flood control bounds what one page load sends, not how many issues reports make: the same error in many page loads is kept to one issue by its stable grouping location (no per-load query, fragment or blob id in a frame's file), not by these budgets. An invalid value keeps flood control on and is reported through `onError`; an invalid field keeps that field's default.

```ts
launch(appToken, {
  limitDetectedReports: { perSignature: 10, perSignatureWindowMs: 60_000, maxReports: 500, maxReportsWindowMs: 3_600_000 },
});
launch(appToken, { limitDetectedReports: false }); // detected reports are not limited at all
```

## Links

- Repository: https://github.com/bugsee/bugsee-javascript/tree/main/packages/webview
- Bugsee: https://bugsee.com

## The `url` trace

The WebView writes the embedded page's sanitized address as the `url` trace, exactly as `@bugsee/browser` does (see its README): on by default, `captureUrl: false` turns it off, `urlSanitizer` is your own hook run after the default. The sanitizer rules, limits and the hook contract are the browser package's (see its README).

## License

MIT. See the LICENSE file.
