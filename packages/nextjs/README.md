# @bugsee/nextjs

Next.js adapter for the Bugsee SDK: server error reporting through `instrumentation.ts` (Node.js and Edge runtimes), browser capture through `instrumentation-client.ts`, and middleware error reporting.

Part of the Bugsee JavaScript SDK (public beta, 0.1.0-beta.x).

Install this package directly in Next.js apps. It is a single install: it bundles the browser, Node.js and Edge SDKs and re-exports the React adapter from `@bugsee/nextjs/client`.

## Install

```sh
npm install @bugsee/nextjs
# or
pnpm add @bugsee/nextjs
# or
yarn add @bugsee/nextjs
```

Optional peer dependencies: `react` >= 18, and `@opentelemetry/api` plus your OpenTelemetry SDK for the automatic OpenTelemetry bridge: `@opentelemetry/sdk-trace-base` (OTel JS 1.x/2.x) or `@opentelemetry/sdk-trace` (OTel JS 2.9+, required on 3.x). Server code requires Node.js 18 or newer.

The OpenTelemetry packages are optional: Turbopack is told not to resolve them at build time, so a project without them builds cleanly (including under Turbopack) and the bridge simply stays off. Installing them turns on the zero-config OpenTelemetry provider (opt out with `setupOtelProvider: false`). webpack keeps an installed peer in its module graph, so webpack builds (including `output: 'standalone'`) bundle it. Turbopack, and Next's file tracing for it, cannot see the import, so a Turbopack `output: 'standalone'` (or serverless) deployment does not copy the peers: to keep the bridge there, include them (and their dependencies) through `outputFileTracingIncludes`, or run the standalone output with a full `node_modules`. If you set `setupOtelProvider: true` explicitly and no OpenTelemetry package can be loaded at runtime, `onError` gets a message saying so.

## Usage

### Server

`register()` picks the Node.js or Edge SDK by runtime. Re-export `onRequestError` so Next.js reports server errors.

```ts
// instrumentation.ts
import { register as bugsee } from "@bugsee/nextjs";

export function register() {
  return bugsee(process.env.BUGSEE_TOKEN!);
}

export { onRequestError } from "@bugsee/nextjs";
```

### Client

Next.js 15.3 and later load `instrumentation-client.ts` in the browser before your app code. Export `onRouterTransitionStart` to record a breadcrumb for each client-side navigation.

```ts
// instrumentation-client.ts
import { registerClient } from "@bugsee/nextjs/client";

registerClient(process.env.NEXT_PUBLIC_BUGSEE_TOKEN!);

export { onRouterTransitionStart } from "@bugsee/nextjs/client";
```

`registerClient` returns a Promise of the client. `@bugsee/nextjs/client` also re-exports the React adapter, so `BugseeErrorBoundary` can be imported from there.

### Middleware (optional)

Errors thrown in Next.js middleware are not delivered to `onRequestError`. Wrap your middleware to capture them:

```ts
// middleware.ts
import { withBugseeMiddleware } from "@bugsee/nextjs/middleware";

export const middleware = withBugseeMiddleware((request, event) => {
  // ...
});
```

Next.js 16 renames the `middleware` file convention to `proxy` (and runs it on the Node.js runtime). The same wrapper works there: put it in `proxy.ts` and export it as `proxy`.

```ts
// proxy.ts (Next.js 16)
import { withBugseeMiddleware } from "@bugsee/nextjs/middleware";

export const proxy = withBugseeMiddleware((request, event) => {
  // ...
});
```

## Source maps (build integration)

`withBugsee` makes `next build` upload source maps to Bugsee, so a minified browser, server or edge stack trace is shown against your original source. It handles both bundlers: webpack (`next build --webpack`, the default up to Next 15) and Turbopack (the default in Next 16).

```js
// next.config.mjs
import { withBugsee } from "@bugsee/nextjs/config";

export default withBugsee(
  {
    // your Next config: an object, a (phase) function, or an async one
  },
  {
    // BUGSEE_APP_TOKEN in the environment (or .env.bugsee-build-plugin) works too
    appToken: process.env.BUGSEE_APP_TOKEN,
  },
);
```

CommonJS works as well: `const { withBugsee } = require("@bugsee/nextjs/config");` in `next.config.js`.

What it does, for a production build:

- Turns on `productionBrowserSourceMaps` (only when you did not set it, and only when this build can actually upload: not for Turbopack with `experimental.sri`, not for Turbopack on Next older than 15.4.0, not on a `dryRun`) so the browser bundles have maps to upload. Where it cannot upload it leaves the option as you set it and says so.
- **webpack**: adds one Bugsee plugin to each of the client, server and edge compilations. Each stamps a debug ID into its bundles inside the build (before Subresource Integrity hashes are taken) and, after emit, uploads the maps of exactly the files that compilation wrote.
- **Turbopack**: has no plugin API, so the upload runs from Next's `compiler.runAfterProductionCompile` hook (Next 15.4.0 or later): after Turbopack wrote `.next` and before Next generates the static pages, it stamps the written bundles with the real `bugsee-cli sourcemaps inject` (verified, and undone if a stamp does not verify), uploads the maps and removes them.
- Deletes the browser maps (`.next/static/**/*.map`, which `next start` and CDNs serve publicly) after a confirmed upload, unless you set `deleteMaps: false` (then they stay in `.next/static` and are served). If `withBugsee` itself turned `productionBrowserSourceMaps` on and the upload is not confirmed, it removes the maps it caused (unless `deleteMaps: false` or `dryRun`) and logs that the build's stack traces won't be symbolicated. Server and edge maps stay on disk (`deleteServerMaps` to remove them).
- Bakes `appVersion` / `appBuild` into every bundle (`compiler.define`) for the runtime SDK.

Your own config is kept: your `webpack` function runs first and its result is extended (Next itself needs a synchronous `webpack` function; an async one fails in Next 16), your `compiler.runAfterProductionCompile` runs before ours, `compiler.define` keys you set win, and `productionBrowserSourceMaps: false` is respected. `next dev`, `next start` and `next export` are not touched.

Options are those of the Bugsee bundler plugins (`appToken`, `appVersion`, `appBuild`, `endpoint`, `deleteMaps`, `dryRun`, `failOnError`, `stripSourcesContent`, `disabled`, `vcs`, `commit`, `allowDirtyCommit`, `registerBuild`, `sizeCheck`, `onError`, `onNotice`, see `@bugsee/webpack-plugin`), plus:

Registering the build sends `build_metadata` (build machine, plugin / Next / bundler / Node versions). Off CI the machine is this computer's hostname (for example `Jane-MacBook-Pro`), as on the Android and iOS plugins; `registerBuild: false` sends none of it.

| Option | Default | |
| --- | --- | --- |
| `serverSourceMaps` | `true` | Emit and upload server and edge maps. With webpack the server and edge compilations get `devtool: "source-map"` if you left it unset; Next's own `experimental.serverSourceMaps` is never changed. |
| `deleteServerMaps` | `false` | Delete server and edge maps after a confirmed upload. |
| `silent` | `false` | Suppress configuration notices (failures are still reported). |

Without a token the integration changes nothing about what Next emits (it adds no source maps, no define, no hook) and uploads nothing.

Things to know:

- The config is resolved once, at load, from the working directory: the token file, the app version and the installed Next version are looked up there. Run `next build` from the project directory. For a Turbopack build the hook is told which project Next is building, and prints a notice if that differs (for example `next build apps/web` from a monorepo root).
- `withBugsee` turns `productionBrowserSourceMaps` on, so the browser maps are written to `.next/static`, which is served publicly. They are deleted after a confirmed upload. If the upload fails (and `failOnError` is off) the maps Bugsee turned on are still removed; only maps you enabled yourself (`productionBrowserSourceMaps: true`), a dry run, or `deleteMaps: false` leave them in place, publicly served. To be sure, set `failOnError: true` so a failed upload stops the build, or delete `.next/static/**/*.map` in your deploy step.
- Next 15's Turbopack builds point two runtime chunks at one shared map. Those chunks are left unstamped and that map is never uploaded. Like Next 16's nomodule-polyfill map (which no bundle points at), it is removed with the other browser maps when Bugsee turned them on (the default); if you set `productionBrowserSourceMaps: true` yourself, or `deleteMaps: false`, it stays in `.next/static`, public. It contains Turbopack's runtime source, not your code.
- Build registration follows the source-map pipeline: the build id is derived from the debug-IDs stamped into the bundles, so an app with source maps turned off (nothing stamped) registers nothing.
- If your own `compiler.define` sets `__BUGSEE_APP_VERSION__` or `__BUGSEE_APP_BUILD__` to a string, that is the value the runtime SDK reports, and the upload and the build registration are labelled with it too. A non-string value is ignored (the resolved version is used).
- `compiler.define` (the baked version and build) needs Next 15.1.0 or later; the Turbopack upload needs 15.4.0 or later.
- `@bugsee/nextjs` depends on `@bugsee/bundler-plugin-core` (which brings `@bugsee/cli`, acorn, magic-string and unplugin) so that `withBugsee` works with no extra install. Only `next.config` loads it; your app bundles never import it. Making it an optional peer would force every user of the config to install it by hand and break `next build` out of the box, so it stays a regular dependency.

Turbopack and Subresource Integrity: Turbopack hashes its output (`experimental.sri`) before the post-build hook runs, so stamping afterwards would make the browser refuse your scripts. An SRI build under Turbopack is therefore left exactly as Next wrote it, with a notice, and no maps are uploaded; build with `--webpack` to upload maps for an SRI build (webpack stamps before the hashes are taken). On webpack with `experimental.sri`, if the in-build stamp itself fails, the fallback of stamping the written files is skipped (it would invalidate the pinned hashes) and nothing is uploaded for that compilation, with a notice. The browser maps Bugsee itself turned on are then deleted again; maps you enabled yourself (`productionBrowserSourceMaps: true`) stay in `.next/static`, publicly served, and the notice says so. "Maps you enabled yourself" means `productionBrowserSourceMaps` was set when `withBugsee` ran: if a wrapper applied after `withBugsee` turns it on, Bugsee still counts the maps as its own and removes them in this failure case. A `//# sourceMappingURL` comment may then point at a map that no longer exists (harmless: only devtools ask for it). On a dry run nothing is deleted.

### Error boundaries

Next's `app/error.tsx`, `app/global-error.tsx` and `pages/_error` catch a render error before the global handlers the SDK installs, so the boundary shows its fallback and nothing is reported. Call `reportNextError` from each boundary. It waits for the in-flight `registerClient` launch, never rejects, and ignores non-Error objects and nullish values (a `getServerSideProps` throw reaches `pages/_error` as `{}` and is already reported by the server).

```tsx
// app/error.tsx. app/global-error.tsx is the same, but must render its own <html><body>.
"use client";
import { useEffect } from "react";
import { reportNextError } from "@bugsee/nextjs/client";

export default function Error({ error }: { error: Error }) {
  useEffect(() => {
    void reportNextError(error);
  }, [error]);
  return <p>Something went wrong.</p>;
}
```

```tsx
// pages/_error.tsx
import type { NextPageContext } from "next";
import { useEffect } from "react";
import { reportNextError } from "@bugsee/nextjs/client";

export default function ErrorPage({ err }: { err?: unknown }) {
  useEffect(() => {
    void reportNextError(err);
  }, [err]);
  return <p>Something went wrong.</p>;
}

// Next passes `err` to the App component, not the page, so hand it down from getInitialProps.
// Browser only: on the server `err` would be serialized into the page HTML.
ErrorPage.getInitialProps = ({ err }: NextPageContext) => ({
  err: typeof window === "undefined" ? undefined : err,
});
```

An error that Next rebuilds from a Server Component render failure reaches the boundary with a `digest` and, in production, a redacted message. The server's `onRequestError` already reports the original, so if you export `onRequestError` you can skip those: `if (!("digest" in error)) void reportNextError(error)`.

## CPU profiling header

The browser CPU profiler (`profiling: true` in the client options) only works when the page is served with `Document-Policy: js-profiling`; otherwise the browser refuses the `Profiler` constructor and the SDK reports one error and leaves profiling off. `withBugsee({ ... }, { jsProfilingDocumentPolicy: true })` (or `withJsProfilingDocumentPolicy(config)` alone) adds it from the config's `headers()`, as one rule that matches document requests (`Accept: text/html`). Because it lives in the config, Next's own server applies it with none of your page or request code involved, so prerendered pages get it too. `output: 'export'` ignores `headers()` entirely: a statically exported site must set the header at its host. Next applies the last matching rule when two set the same header, so the rule goes first and your own `headers()` rules that set a `Document-Policy` get `js-profiling` appended to their value. It is off by default: the header is never added unless you ask. It is appended to a `Document-Policy` the response already has (never overwriting it; an existing `js-profiling` member, including `js-profiling=?0`, is kept as written; the value is read as an RFC 8941 dictionary, so a comma inside a quoted string is not a member boundary, and a value with an unclosed quote is left untouched) and the added rule matches requests that accept HTML (`Accept: text/html`), so JSON fetches and assets do not get it. Next cannot see the response content type in a config rule: a route handler opened directly in a browser address bar (which sends `Accept: text/html`) also gets the harmless header, and an app rule of your own that sets `Document-Policy` keeps its own `source` and gets `js-profiling` appended wherever it applies. A `Document-Policy` set somewhere else (middleware, a route handler, a CDN or reverse proxy) is not seen here: add `js-profiling` to it yourself. Behind a CDN, make sure it passes the header through and does not serve a cached page that lacks it (the rule is keyed on the `Accept` header, so a CDN that caches by URL alone can replay a page fetched without `text/html`; vary on `Accept` or set the header at the CDN).


## Options

Both `register(appToken, options)` and `registerClient(appToken, options)` accept the SDK launch options. The most relevant ones:

- Server: `instrumentIncomingRequests` (default `true`), `captureLocalVariables` (default `false`), `detectHangs` (default `true`).
- Client: `captureLogs`, `captureNetwork`, `maxRecordingTime` (seconds, default `60`), `replay` (or `false` to turn replay off).
- Server: `setupOtelProvider` (default `true`), set `false` if you manage OpenTelemetry yourself.

## Entry points

- `@bugsee/nextjs`: `register`, `onRequestError`, `createOnRequestError`, `getBugseeTraceData`.
- `@bugsee/nextjs/client`: `registerClient`, `reportNextError`, `onRouterTransitionStart`, plus the React adapter.
- `@bugsee/nextjs/middleware`: `withBugseeMiddleware`.
- `@bugsee/nextjs/config`: `withBugsee` (build-time; import it from `next.config`, never from app code).
- `@bugsee/nextjs/server` and `@bugsee/nextjs/edge`: the Node.js and Edge compositions that `register()` loads for you.

## Links

- Repository: https://github.com/bugsee/bugsee-javascript/tree/main/packages/nextjs
- Bugsee: https://bugsee.com

## Navigation breadcrumbs

`onRouterTransitionStart` writes one `navigation` breadcrumb per soft navigation. The `href` (in the message and in `data.href`) is run through the SDK's location sanitizer first, so a `?code=...`, `?state=...`, `#access_token=...` or a `;jsessionid=` never reaches the bundle (the location denylist: the shared URL-parameter keys, which include the exact names `code` and `key` and credential compounds like `access_key`, plus the exact keys `state`, `session`, `sid`, `ticket`; `t` is not redacted). Ids, emails and other values in a path segment are not redacted, only token shapes and sensitive `;key=value` matrix segments.

## License

MIT. See the LICENSE file.
