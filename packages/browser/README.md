# @bugsee/browser

The browser platform build of the Bugsee JavaScript SDK: global error and unhandled-rejection capture, console and network capture, user-interaction breadcrumbs, session replay, and IndexedDB-backed persistence.

Part of the Bugsee JavaScript SDK (public beta, 0.1.0-beta.x).

This is an internal building block of the Bugsee SDK, not intended to be installed directly. Install `@bugsee/bugsee` instead. It selects this build automatically in the browser and adds performance monitoring (web vitals, navigation and interaction transactions), trace propagation and OpenTelemetry on top of it.

The framework adapters (`@bugsee/react`, `@bugsee/vue`, `@bugsee/angular`, `@bugsee/svelte`, `@bugsee/solid`, and the Next.js, Nuxt, Remix, SvelteKit and Astro adapters), `@bugsee/webworker`, `@bugsee/webview` and `@bugsee/electron` also build on it.

What it contains:

- `launch(appToken, options)` and `launchCore`, the browser composition root (`launch` returns a `Promise` of the client).
- Capture sources: window errors, unhandled rejections, interactions, navigation, input, system events and traces, DOM view hierarchy.
- The report dialog, and the wiring of the fetch transport and IndexedDB bundle storage.

## App version and build

Reports carry the version and build of your app. The most direct way is to pass them to `launch`:

```js
await launch('<app-token>', { appVersion: '2.4.1', appBuild: '381' });
```

Bugsee can also pick them up at build time. The Bugsee Vite and webpack plugins inject the constants `__BUGSEE_APP_VERSION__` and `__BUGSEE_APP_BUILD__` automatically when you give `appVersion` and `appBuild` to the plugin, or when `BUGSEE_APP_VERSION` and `BUGSEE_APP_BUILD` are set in the build environment. You can also define those two constants yourself in your bundler, or set `__BUGSEE_APP_VERSION__` and `__BUGSEE_APP_BUILD__` as globals before launching (for example `window.__BUGSEE_APP_VERSION__ = '2.4.1'`). Options passed to `launch` always win over the build-time values.

**Angular (esbuild `application` builder) and other builds without a Bugsee plugin.** A browser cannot read your `package.json` at runtime, so the version has to be baked in at build time. Angular's builder takes a `define` map in `angular.json` (`projects.<app>.architect.build.options.define`):

```json
"define": {
  "__BUGSEE_APP_VERSION__": "\"2.4.1\"",
  "__BUGSEE_APP_BUILD__": "\"381\""
}
```

Generate those two lines in CI from your own version and commit id (a small script that writes `angular.json`, or `ng build --configuration` with a configuration-specific `define`). The same two constants work for any bundler that can substitute globals: esbuild and Vite take `define`, webpack uses `DefinePlugin`, and Rollup has no `define` option, so use a replacement plugin such as `@rollup/plugin-replace` (`replace({ preventAssignment: true, values: { __BUGSEE_APP_VERSION__: JSON.stringify('2.4.1'), __BUGSEE_APP_BUILD__: JSON.stringify('381') } })`). Without any of these the report shows `0.0.0` and the SDK warns once in the console.

If no version can be found, Bugsee logs a single warning to the console and reports the version as `0.0.0` and the build as `0`. A page can also declare them in its HTML:

```html
<meta name="bugsee:app-version" content="2.4.1">
<meta name="bugsee:app-build" content="381">
```

When more than one source is present, the order is: launch options, then build-time constants, then meta tags.

## Links

- Repository: https://github.com/bugsee/bugsee-javascript/tree/main/packages/browser
- Bugsee: https://bugsee.com

## Persistence

By default the rolling capture window and the queue of reports waiting to upload are kept in IndexedDB, so, where the browser supports it, the recent past survives a page reload or a browser restart, and a report interrupted mid-upload is sent on the next visit. Data is stored in per-app databases named `bugsee-<hash>`, `bugsee-capture-<hash>` and `bugsee-markers-<hash>`.

Pass `persist: false` to keep everything in memory instead. The default applies only when the page exposes both an IndexedDB object and Web Locks (`navigator.locks`, which needs a secure `https://` context; Safari before 15.4 and some embedded WebViews lack it): without locks a previous visit's data can never be recovered or cleaned up, so the SDK stays in memory instead. Pass `persist: true` to store anyway. If the browser refuses to store data (over quota, some private modes), writes fail best-effort and are reported to `onError`; the SDK does not switch to memory at that point. Any `persist` value other than `true` or `false` counts as off and is reported.

With `persist: false` (set explicitly, or chosen automatically because the page has no IndexedDB or Web Locks) the SDK opens no IndexedDB database at all, including the device-id one (`bugsee-device-id`), and creates no Cache API entry. The anonymous device id is then kept only in `localStorage` and a first-party cookie, so it still survives a reload; with both unavailable it is regenerated on every page load. With persistence on it is also mirrored into IndexedDB, the Cache API and the Cookie Store.

## The `url` trace

The `url` system trace records the address of the page the user is on, sanitized, as a held step curve: written at start and whenever the URL changes (the Navigation API's `currententrychange` where present, otherwise `history.pushState`/`replaceState`, `popstate` and `hashchange`). It is on by default and independent of the performance extension. `captureUrl: false` turns it off (any non-boolean value also turns it off and is reported). It needs `captureSystemTraces`. The navigation source behind it is shared with the performance extension through the carrier (one source per carrier, normally one per window: with several windows on ONE carrier the first window's source wins, so give each window its own carrier), and it never removes a `history` wrapper that another library installed after launch: when the SDK stops while such a wrapper sits on top of its own, its wrapper stays in the chain as an inert pass-through.

What the default sanitizer does to the address:

- redacts the password of userinfo, and the values of sensitive keys in the query, the fragment, the hash-router query (`#/route?code=...`, also after a real query) and `;key=value` matrix path segments, plus secret-shaped tokens (JWT, AWS, Stripe, GitHub);
- the sensitive keys are the shared URL-parameter denylist (`isSensitiveUrlKey`: the substring list, such as `token`, `password`, `auth`, `api_key`; the EXACT names `code`, `key` and `sig`; and a closed list of credential compounds such as `access_key`, `app_key`, `session_key`, `Ocp-Apim-Subscription-Key`, `signing_key`, `device_code`, `reset_code`) plus, for the page address only, these keys matched exactly (case and `-` `_` `.` ignored; `code[]`, `code%5B%5D` and `+code` match too): `state`, `session`, `sid`, `ticket`. `code` and `key` are exact, never substrings, so `keyword`, `sortKey`, `statusCode`, `countryCode` and `zipcode` are kept. Being a substring list, the shared one already catches `sessionid`, `signature`, `otp` and `code_verifier`, and over-redacts harmless keys that merely contain a listed word (for example `?footprint=`). `t` is deliberately not redacted (too common, and a false redaction loses the screen's identity), so a secret under a key outside the list is not caught;
- sanitizes a URL or a path with a query nested in a query value or in the fragment (`?next=https://x/?token=...`, `?returnTo=%2Freset%3Ftoken%3D...`, `#next=https%3A%2F%2F...`, also half-encoded or double-encoded, and with invalid escapes tolerated one escape at a time), to two levels, for `file:` pages too; a third level is not scanned. Each level costs at most about 3 times its input, which is why the depth is fixed;
- by scheme: `data:`, `javascript:` and `vbscript:` become `<scheme>:%3Credacted%3E`; `blob:` and `filesystem:` keep only the inner origin (`blob:https://a.com`); `file:` becomes `file:///.../<last segment>` (its query and fragment are kept and redacted like http's); any other scheme is handled like an http URL;
- reads a raw string the way a browser would (`https:/u:p@a.com`, `https:\\u:p@a.com\x`, `file:C:\Users\bob\a.html`);
- clips an address longer than 8192 characters FIRST (before any scan, and marks it `%3Ctruncated%3E`; a cut inside a percent-escape drops the partial escape), so a pathological URL cannot cost the app main-thread time inside its own `pushState`.

What it does NOT do: it does not redact ids, emails, long base64 strings or other values in a path segment (`/users/42`, `/verify/9f8a7b6c`; only token shapes and sensitive `;key=value` segments are), and `file:` paths keep their last segment. Query keys are kept, so two screens stay distinguishable. If your paths carry secrets, add a `urlSanitizer`.

`urlSanitizer: (url) => string | null` is your own hook. It runs after the default and receives its result; the string it returns is written as given (clipped at 2048 characters, marked `%3Ctruncated%3E`), so it is up to you not to put back what the default removed. It runs synchronously inside the navigation, so keep it cheap. Return `null` to write nothing for that URL. A throw, or a result that is neither a string nor `null`, is reported through `onError` and writes nothing. In every case where nothing is written, the previous URL stays held (a held trace cannot be retracted). The hook applies to the `url` trace only, not to network events, breadcrumbs, transaction names or the replay stream, and it is kept by `relaunch()`.

The same sanitizer is applied to the other places the SDK writes the page address: the pageload and navigation transaction names (path only, no query), the Next.js navigation breadcrumb, resource-timing span descriptions, and the `href` of the replay stream's opening Meta event.

The SDK protects the origin's storage quota by default whenever it persists to IndexedDB (set `diskProtection: false` to opt out; any other value keeps it on). It watches `navigator.storage.estimate()` headroom (`quota - usage`; an estimate, not device free space) every 5 minutes, and every 30 seconds once headroom is under 500 MiB. Under 50 MiB it stops writing replay, logs and network data to IndexedDB, and under 10 MiB it writes nothing, except that, when the state comes from a storage READING, the small `capture` state record of the system traces is still written so that a recovered report can say why it is empty (a `QuotaExceededError`, `AbortError` or `InvalidStateError` on a write pins the state and blocks that exception too; traces, events, input and breadcrumbs keep being written until then); the in-memory window is kept either way, so a report built while the page is alive holds everything the page still has in memory (records already written to a database the browser can no longer read are not in it; records still queued for it or refused by it are, and a database that stops answering is given up on after 5 seconds without progress; while it stays unreadable a report waits at most 2 seconds for it and is built from what is queued or refused, and once a read of the database completes again, even a slow one, every record it holds is back in the next report: a read that overruns its 2 seconds is not abandoned but finishes in the background, so a slow but healthy database is never treated as dead for good; its data is discarded and it does not delay the deletion of an evicted part), and what a crash or reload loses is the data that was not written. A state is left only 10 MiB above its threshold, and a write refused with `QuotaExceededError` moves it to the out-of-space state until a write succeeds again. Chromium reports a flat, generous headroom from `estimate()`, so on Chrome a refused write (Chrome reports it as `QuotaExceededError`, `AbortError` or `InvalidStateError`) is what triggers the protection. When replay has been written again for 5 seconds the recorder restarts with a fresh full snapshot. `captureDiskSpace: true` (off by default; only the boolean `true` counts) adds the telemetry: with replay on, the `capture` system trace also states `low_disk_space` and `no_disk_space`. It needs the protection and a durable store, and is reported once through `onError` when there is none.

## Dropping reports you do not want

The browser's benign `ResizeObserver loop completed with undelivered notifications` / `ResizeObserver loop limit exceeded` window notices (stackless, no thrown `Error`) are never reported; no option is needed.

`reportUnhandledRejectionsAsHandled: true` reports an unhandled promise rejection as handled (`crash.json` `handled: true`) instead of unhandled; it is an error report either way, never a crash. It does not apply to the rejection that ends a Node process, to an Electron renderer's reports (the renderer's own setting wins), or to Angular rejections zone.js routes to its `ErrorHandler`.

Errors raised ENTIRELY by browser-extension scripts (every frame, of the error and of each error in its `cause` chain, `chrome-extension://`, `moz-extension://`, `safari-web-extension://`) are dropped by default (`ignoreExtensionErrors: false` reports them); the drop is counted and reported through `onError` at the 1st, 10th, 100th... drop. `ignoreScriptUrls: ['cdn.chat.example', /widget\.js$/]` does the same for any script URL: it drops a DETECTED error (never `logException`) only when EVERY script frame (also of its `cause` chain) matches, so an application error passing through a widget or extension frame is still reported.

Noisy errors (an opaque cross-origin `Script error.` from a chat widget) can also be dropped by message. Two ways, both applying to crash and error reports (never to a user-initiated bug report) and both running before anything is persisted or uploaded, so a dropped report leaves no queued bundle, recovery marker or attachment:

```ts
const client = await launch(appToken, {
  // A string matches as a substring, a RegExp as a search; anchor it for an exact match.
  ignoreErrors: ['ResizeObserver loop', /^Script error\.$/],
});

// Programmatic (applies once `launch` has resolved): return true to drop. Runs before `before` (the scrubber).
client.setReportHandler({ ignore: (request) => request.report.summary?.includes('chat-widget') === true });
```

A framework adapter that serialises its options to JSON (Astro, Nuxt runtime config) turns a RegExp into `{}`: pass `{ source: '^Script error\\.$', flags: '' }` there instead. Rules are matched against the report summary, the exception reason and `Name: reason`. The report is built first and filtered afterwards, so the opaque `Script error.` (no stack, no file) is visible to the filter. A RegExp rule is never run on a message longer than 1000 characters (that report is sent), and a pattern with catastrophic backtracking (`/(a+)+$/`) is your responsibility: it runs synchronously on the report path. Both fail open: an invalid `ignoreErrors` value ignores nothing, and a throwing `ignore` sends the report; each is reported through `onError`. `ReportHandler.before` fails open too, as the Android SDK's report handlers do: a crash or error report is rare, and dropping it would leave you with no record of it. Only an explicit `null` return vetoes the report. A window error (`window.onerror`, with the page alive) reaches `before` as `type: 'error'` with `source.mechanism: 'uncaught'` and `crash.handled === false`, not as a `crash`; a filter keyed on `type === 'crash'` should use the mechanism. It must return the request (or a copy of it) or `null`, synchronously. Whatever goes wrong, what is sent is built only from what your handler produced, and nothing it changed or removed is ever put back. What `before` sees is what is sent: `report.email` already holds the user identifier, so deleting it (or setting it to `null`) sends no email, and `report.attributes` go into the report's attributes over the global ones, so deleting them sends none of the report's own. A `before` that throws is reported through `onError` (its error, then `ReportHandler.before threw: ...`) and the request is sent as its in-place edits left it. A copy that is not a whole request is reported once and the COPY is sent: a field the SDK reads that is of the wrong type or not the copy's own is left out (`summary`, `description`, `email`, `crash`, attachments) or sent empty (`labels`, `signatures`, `attributes`); deleting an optional one is not a problem. Only the ids, type, severity and the source's type and mechanism come from the request as it was, because they carry no content. A copy without a report (`{}`), or a crash your handler left unusable (`null` exception, `{}`, a string), sends a minimal crash: an exception named `Error` with one constant frame, `<unusable crash>`, and nothing of the original (a handler may have scrubbed the frames in place before it broke the crash). Such a report does not group with the full one; every such report of your app groups into two issues, one for handled reports and one for unhandled ones (until the backend's JavaScript signature stops including whether the report was handled, bugsee-background-worker#218). A crash your handler left that cannot be serialised (too large, a cycle) is sent stripped from what YOUR handler left: its exception names and frames, never a message, locals or source lines. Any other return (`undefined`, a string, an array, the report alone) is reported once and the request is sent as its in-place edits left it, a broken field left out or emptied the same way. The SDK never holds against a request what it arrived with (a report an Electron renderer forwarded is sent as the renderer built it).

**An `async` `before` is not awaited.** It is reported once (`ReportHandler.before returned a promise: the report was sent without waiting for it`) and the report is sent at once, as the request stood when `before` returned (its edits before the first `await`), detached from the object it keeps editing; its later rejection is ignored. Anything it scrubs after its first `await` is sent unscrubbed.

What can still be partial, the price of failing open: a `before` that throws half-way sends the fields it had not scrubbed yet, an `async` one sends what it scrubs after its first `await`, and one that returns garbage sends its in-place edits as far as they went. `ReportHandler.after` may still edit the report; a field it sets to the wrong type is left out by assembly and reported once, and one it leaves unsendable (the report or the source deleted) has a minimal report sent, reported once. Console, network and log capture are not scrubbed by `before` (use the event filters), and a native crash recovered on the next launch passes no handler. If your app must never send unscrubbed data, scrub synchronously, wrap your scrubber, and set the fields to a safe value in a `finally` block.

A page that throws the same error over and over (a third-party script failing in a loop) is flood-controlled by default. Detected reports (uncaught errors, unhandled rejections, detected HTTP errors) are limited; `logException`, a bug report, `upload()`, a hang and a native crash never are (nor the first report that ends a Node process). An Electron renderer's detected errors are limited in the renderer and again in main, whose budgets are shared by every window and survive a reload. Both bounds are sliding windows: at most 5 reports of one signature (same report type, and the same exception name, reason and first application frame of the error and of each error in its cause chain) in any 10 minutes (a burst of 5, then nothing until the oldest leaves the window, then a fresh burst), and at most 100 detected reports in any hour. Detected reports do not count against the limit of 100 reports per minute that `logException` uses, so a flood of detected errors never silences your own reports. A budget is spent only by a report that is really sent: one your `before` handler vetoes costs nothing, and ignored reports (`ignoreErrors`, `ignoreScriptUrls`, `ignoreExtensionErrors`, `ignore`) do not count. Drops are counted, and so is a detected report the full report queue (100 waiting to be assembled) refuses: the first drop of each kind is reported once through `onError`, and the next detected report that is sent carries `Not sent (flood control): N ...` lines in its description (the two lines overlap: a dropped repeat of that error is counted in both). Drops are left unnoted only when no detected report is sent after them (the page or process ends first). `relaunch()` starts every budget over. The budgets belong to one client, which in a page is one page LOAD: a navigation or a reload starts them over, and they never span users. Flood control bounds what one page load sends, not how many issues reports make: the same error in many page loads is kept to one issue by its stable grouping location (no per-load query, fragment or blob id in a frame's file), not by these budgets. Tune or turn it off:

```ts
await launch(appToken, {
  limitDetectedReports: { perSignature: 10, perSignatureWindowMs: 60_000, maxReports: 500, maxReportsWindowMs: 3_600_000 },
});
await launch(appToken, { limitDetectedReports: false }); // detected reports are not limited at all
```

An invalid value keeps flood control on and is reported through `onError`; an invalid field of the object keeps that field's default.

## Attributes and hostile arguments

`Bugsee.setAttribute(key, value)` takes a string key and a string, a finite number, a boolean or a list of at most 1,000 strings. A string value, or a list's strings counted together, is at most 1,024 characters (as on Android); a longer value is refused, never cut. The SDK keeps a copy of a list. Anything else is refused: the attribute keeps its previous value, and the refusal is reported through `onError`. Before this change, an over-long list was kept and sent. A report attribute that a `ReportHandler.before` sets to a value that cannot be sent (too long, of the wrong type) is left out and reported by count, and the report carries no value under that name: a global attribute of the same name does not stand in for it.

No public method throws into your code. Each of these values is dropped, or changed to something usable, and reported once through `onError`:
- a log message that cannot be turned into text;
- a log level that is not a level (logged at `info`);
- a breadcrumb that is not a plain object;
- an event or trace name that is not a string;
- a filter that is not a function (the previous filter is kept);
- a `flush` / `stop` timeout that is not a number (no timeout is applied). A number is read as a timer would need it and is not reported: `NaN`, a negative value or `-Infinity` means do not wait, `Infinity` (or 2^31-1 ms or more) means no bound.

## CPU profiling (opt-in, Chromium)

`launch(token, { profiling: true })` attaches a sampled CPU profile of the last minute (`maxRecordingTime`) to each report, as `profile.json`. It is the same V8 `.cpuprofile` format the Node SDK produces, so the viewer reads both. It uses the [JS Self-Profiling API](https://wicg.github.io/js-self-profiling/): Chromium 94+ only, off by default.

The page MUST be served with this response header, or the browser refuses the `Profiler` constructor:

```
Document-Policy: js-profiling
```

Serving it is the job of whoever serves your HTML: the meta-framework adapters can add it for you, opt-in (`@bugsee/nextjs/config` `jsProfilingDocumentPolicy`, `@bugsee/nuxt` `server.jsProfilingDocumentPolicy`, `@bugsee/sveltekit` `createHandle({ jsProfilingDocumentPolicy })`). On a static host or CDN, set the response header there (e.g. Netlify/Cloudflare `_headers`, a Vercel `headers` entry, an nginx `add_header`), and keep any `Document-Policy` you already send, adding `js-profiling` to it with a comma.

Without the header (or in Firefox and Safari) the SDK reports one error to `onError`, once, and profiling stays off; nothing else changes. `profilingSamplingIntervalMicros` sets the sampling interval (default 10000, i.e. 10 ms; Chromium may raise it to its own minimum, 10 ms in current builds). Script URLs in the profile go through the same sanitizer as every other URL in a report. Measured overhead at 10 ms on a CPU-bound page: within measurement noise (under 1%).

## License

MIT. See the LICENSE file.

## The `route` and `view` traces

`client.setRoute('/orders/:id')` records the route the user is on as the `route` system trace, and `client.setView('OrderDetail')` (or `{ name, type }`, or `null` for "no view") records the screen as the `view` trace. Both are held step curves, de-duplicated, and written by the browser, a WebView and an Electron renderer (Node holds the value and writes nothing). Pass the router's PATTERN, not the concrete URL: a fragment and any query are cut (a `?` that is router syntax, such as `/:id?` or `/:id(colou?r)`, stays), userinfo and e-mail addresses (plain, `%40`-encoded or non-ASCII) are removed, an optional literal character such as `/ab?cd` is read as a query, secret shapes are redacted and the value is clipped (route 1024 characters, view name and type 256). A WebView writes `route` only: its native host owns `view`. Several Electron renderers interleave their `route`/`view` values in one stream, as the `url` trace does. A navigation reported to an adapter before the SDK is launched is dropped (not held), and a committed navigation whose component name is unreadable leaves the previous `view` held; `setView(null)` clears it. The framework adapters (`@bugsee/react`, `vue`, `solid`, `angular`, `svelte`/SvelteKit, `nuxt`) call `setRoute` on committed navigations; they call `setView` only when they can read a component name that is not minified, so `setView` is the only guaranteed source of the `view` trace. A plain page without an adapter writes no `route` (the `url` trace is its page-level record).
