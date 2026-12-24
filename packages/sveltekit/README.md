# @bugsee/sveltekit

SvelteKit adapter for the Bugsee SDK: server hooks (`handle` and `handleError`) and client hooks, so one session covers the server request and the browser that triggered it.

Part of the Bugsee JavaScript SDK (public beta, 0.1.0-beta.x).

Install this package directly in SvelteKit apps. It is a single install: it bundles the browser, Node.js and Edge SDKs and the Svelte adapter.

## Install

```sh
npm install @bugsee/sveltekit
# or
pnpm add @bugsee/sveltekit
# or
yarn add @bugsee/sveltekit
```

The Bugsee server adapter requires Node.js 18 or newer; SvelteKit 3 applications require Node.js 22.17 or newer.

## Usage

### Server hooks

Launch Bugsee on the server, add the `handle` hook (it injects the trace into the page head) and the `handleError` hook.

```ts
// src/hooks.server.ts
import { sequence } from "@sveltejs/kit/hooks";
import { registerServer } from "@bugsee/sveltekit/server";
import { handle as bugseeHandle, handleErrorWithBugsee } from "@bugsee/sveltekit";

registerServer(process.env.BUGSEE_TOKEN!);

export const handle = sequence(bugseeHandle);
export const handleError = handleErrorWithBugsee();
```

Add your own handles to `sequence(...)` as usual.

### Server error hook

`handleErrorWithBugsee(appHandler?)` from `hooks.server.ts` files each unexpected server error (4xx are skipped) as an unhandled error, never a crash: the server survives. If you pass your own `appHandler`, it runs first and its return value (or throw, or rejection) reaches SvelteKit unchanged; the report is filed once it settles: handled if it returned, unhandled if it threw or rejected (a handler that never settles files nothing).

### Client hooks

Launch the browser SDK in the client hooks file, which runs only in the browser, and wire the client error hook.

```ts
// src/hooks.client.ts
import { PUBLIC_BUGSEE_TOKEN } from "$env/static/public";
import { registerClient, handleErrorWithBugsee } from "@bugsee/sveltekit/client";

registerClient(PUBLIC_BUGSEE_TOKEN);

export const handleError = handleErrorWithBugsee();
```

The example above is for SvelteKit 2. On SvelteKit 3, `$env/static/public` fails the client build with a missing export unless the variable is declared in `src/env.ts`. Declare it there and import it from `$app/env/public` instead (on SvelteKit 3, `$env/static/public` is only a deprecated alias with no type declarations, so prefer the new import):

```ts
// src/env.ts
import { defineEnvVars } from "@sveltejs/kit/env";

export const variables = defineEnvVars({
  PUBLIC_BUGSEE_TOKEN: {
    public: true,
    static: true,
    // A declared variable without a schema must be set when building.
    // This keeps a missing token non-fatal.
    schema: (v) => v ?? "",
  },
});
```

```ts
// src/hooks.client.ts (Kit 3)
import { PUBLIC_BUGSEE_TOKEN } from "$app/env/public";
import { registerClient, handleErrorWithBugsee } from "@bugsee/sveltekit/client";

registerClient(PUBLIC_BUGSEE_TOKEN);

export const handleError = handleErrorWithBugsee();
```

`registerClient` returns a Promise of the client. `handleErrorWithBugsee(appHandler?)` calls your own handler if you pass one and reports the error once that handler settles: handled if it returned, unhandled if it threw or rejected (a handler that never settles files nothing). Without a handler the report is unhandled.

### Component names in minified builds (optional)

Install the Svelte preprocessor so clicks and errors are attributed to the component that rendered them, even after minification:

```sh
npm install --save-dev @bugsee/svelte-plugin-component-annotate
```

```js
// vite.config.ts (Kit 3: pass options to the plugin; Kit 3 errors if a svelte.config.js exists)
import { componentAnnotatePreprocessor } from "@bugsee/svelte-plugin-component-annotate";
import { sveltekit } from "@sveltejs/kit/vite";

export default {
  plugins: [sveltekit({ preprocess: [componentAnnotatePreprocessor()] })],
};
```

On Kit 2, put `preprocess: [componentAnnotatePreprocessor()]` in `svelte.config.js` instead.

### Edge deployments

For edge targets, use `registerServerEdge` and `createEdgeHandle` from `@bugsee/sveltekit/edge` in place of `registerServer` and `handle`.

## CPU profiling header

The browser CPU profiler (`profiling: true` in the client options) only works when the page is served with `Document-Policy: js-profiling`; otherwise the browser refuses the `Profiler` constructor and the SDK reports one error and leaves profiling off. `createHandle({ jsProfilingDocumentPolicy: true })` (and `createEdgeHandle({ jsProfilingDocumentPolicy: true })`) set it on the response `resolve` produces. Only boolean `true` turns it on. It is off by default: the header is never added unless you ask. It is appended to a `Document-Policy` the response already has (never overwriting it; an existing `js-profiling` member, including `js-profiling=?0`, is kept as written; the value is read as an RFC 8941 dictionary, so a comma inside a quoted string is not a member boundary, and a value with an unclosed quote is left untouched) and goes on HTML documents only, not on JSON, assets or redirects. A prerendered page never runs `handle`, whatever the adapter (`adapter-static`, a CDN, or `adapter-node` serving it from its own static files): set the header at the host for those.


## Options

Both `registerServer(appToken, options)` and `registerClient(appToken, options)` accept the SDK launch options. The most relevant ones:

- Server: `instrumentIncomingRequests` (default `true`), `captureLocalVariables` (default `false`), `detectHangs` (default `true`).
- Client: `captureLogs`, `captureNetwork`, `maxRecordingTime` (seconds, default `60`), `replay` (or `false` to turn replay off).

## Links

- Repository: https://github.com/bugsee/bugsee-javascript/tree/main/packages/sveltekit
- Bugsee: https://bugsee.com

## License

MIT. See the LICENSE file.
