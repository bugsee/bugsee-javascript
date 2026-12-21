# @bugsee/astro

Astro integration for the Bugsee SDK: it launches the browser client on every page and adds a server middleware that launches the server SDK, reports request errors and injects the trace.

Part of the Bugsee JavaScript SDK (public beta, 0.1.0-beta.x).

Install this package directly in Astro apps. It is a single install: it bundles the browser, Node.js and Edge SDKs.

## Install

```sh
npm install @bugsee/astro
# or
pnpm add @bugsee/astro
# or
yarn add @bugsee/astro
```

Server code requires Node.js 18 or newer.

## Usage

Add the integration to your Astro config. There is nothing else to wire.

```js
// astro.config.mjs
import { defineConfig } from "astro/config";
import { bugsee } from "@bugsee/astro";

export default defineConfig({
  integrations: [
    bugsee({ appToken: process.env.BUGSEE_TOKEN, runtime: "node" }),
  ],
});
```

Use `runtime: "edge"` for Vercel or Cloudflare edge deployments. The default is the Node.js runtime.

The token is inlined into the client script so the browser can launch. An application token is not a secret.

## Options

- `appToken`: your Bugsee application token (required).
- `runtime`: `"node"` (default) or `"edge"`.
- `client`: extra browser launch options, for example `{ replay: false }` or `{ maxRecordingTime: 30 }`.
- `server`: extra server launch options, for example `{ captureLocalVariables: true }`.

```js
bugsee({
  appToken: process.env.BUGSEE_TOKEN,
  client: { captureNetwork: true },
  server: { instrumentIncomingRequests: true },
});
```

## Island hydration errors

Astro catches an island's hydration failure itself and re-dispatches it as a cancelable `astro:hydration-error` event (plus a `console.error`); nothing is rethrown, so the page's error handlers never see it. The browser launch listens for that event and reports the error, without cancelling the event, so Astro's own console output is unchanged. For component errors during rendering, also add the matching island adapter (`@bugsee/react`, `@bugsee/vue`, ...).

## CPU profiling header

The browser CPU profiler (`profiling: true` in the client options) only works when the page is served with `Document-Policy: js-profiling`; otherwise the browser refuses the `Profiler` constructor and the SDK reports one error and leaves profiling off. Set `bugsee({ appToken, jsProfilingDocumentPolicy: true })` in `astro.config.mjs` (or pass it to `createBugseeMiddleware` / `createEdgeMiddleware` when you wire the middleware yourself): the middleware adds the header to the HTML responses it serves. Only boolean `true` turns it on (any other value stays off). It is off by default: the header is never added unless you ask. It is appended to a `Document-Policy` the response already has, never overwriting it (an existing `js-profiling` member, including `js-profiling=?0`, is kept as written), and goes on HTML documents only, not on JSON, assets or redirects. Prerendered (static) pages are not served through the middleware: set the header at the host for those.

## Links

- Repository: https://github.com/bugsee/bugsee-javascript/tree/main/packages/astro
- Bugsee: https://bugsee.com

## License

MIT. See the LICENSE file.
