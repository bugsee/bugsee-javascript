# @bugsee/nuxt

Nuxt module for the Bugsee SDK: it wires the browser client (with the Vue error handler) and the Nitro server from one entry in `nuxt.config.ts`.

Part of the Bugsee JavaScript SDK (public beta, 0.1.0-beta.x).

Install this package directly in Nuxt 3 apps. It is a single install: it bundles the browser, Node.js and Edge SDKs and the Vue adapter.

## Install

```sh
npm install @bugsee/nuxt
# or
pnpm add @bugsee/nuxt
# or
yarn add @bugsee/nuxt
```

Peer dependencies (all optional, normally already present in a Nuxt app): `nuxt` >= 3, `@nuxt/kit` >= 3 and `nitropack` >= 2. Server code requires Node.js 18 or newer.

Tested against Nuxt 4 and the Nuxt 5 alpha (5.0.0-alpha.0), on Nitro v3 and on Nitro v2. From Nuxt 4.6 the module registers
server plugins built on `nuxt/server` (the only server surface that exists without `nitropack`); older Nuxt versions keep
the `nitropack/runtime` plugins. On Nuxt 5 with Nitro v3, `@bugsee/vite-plugin` uploads the maps of the
intermediate server output but does not delete them (Nitro and Nuxt read that output back while they bundle), so the default
`deleteMaps` works there too.

## Usage

Register the module and pass your token in the `bugsee` block. There is nothing else to wire.

```ts
// nuxt.config.ts
export default defineNuxtConfig({
  modules: ["@bugsee/nuxt"],
  bugsee: {
    appToken: process.env.BUGSEE_TOKEN,
  },
});
```

The module adds a client plugin that launches the browser SDK and installs the Vue error handler, and a Nitro server plugin that launches the server SDK and reports Nitro errors. On an edge Nitro preset (for example Cloudflare or Vercel Edge) it ships the edge SDK instead of the Node.js one.

The token is written to Nuxt's public runtime config so the browser can launch. An application token is not a secret.

## Options

- `appToken`: your Bugsee application token (required).
- `client`: extra browser launch options, for example `{ replay: false }` or `{ maxRecordingTime: 30 }`.
- `server`: extra Nitro (server) launch options, for example `{ captureLocalVariables: true }`.
- `sourceMaps`: `true` or the `@bugsee/vite-plugin` options. Stamps debug-IDs into the Nitro server bundles and uploads their source maps after `nuxt build` (see below). Off by default.

```ts
export default defineNuxtConfig({
  modules: ["@bugsee/nuxt"],
  bugsee: {
    appToken: process.env.BUGSEE_TOKEN,
    client: { captureNetwork: true },
    server: { instrumentIncomingRequests: true },
  },
});
```

## CPU profiling header

The browser CPU profiler (`profiling: true` in the client options) only works when the page is served with `Document-Policy: js-profiling`; otherwise the browser refuses the `Profiler` constructor and the SDK reports one error and leaves profiling off. Set `server: { jsProfilingDocumentPolicy: true }` in the module options (or pass it to `installBugseeNitro`); it is added in Nitro's `render:response` hook, on node and edge presets alike, and merged with a `Document-Policy` your `routeRules.headers` or middleware already set. It is off by default: the header is never added unless you ask. It is appended to a `Document-Policy` the response already has (never overwriting it; an existing `js-profiling` member, including `js-profiling=?0`, is kept as written; the value is read as an RFC 8941 dictionary, so a comma inside a quoted string is not a member boundary, and a value with an unclosed quote is left untouched) and goes on HTML documents only, not on JSON, assets or redirects. Prerendered or static pages, and pages replayed by a CDN, never run that hook: set `Document-Policy: js-profiling` in the static host / CDN (or with `routeRules` headers) for those.


## Source maps

`@bugsee/vite-plugin` only sees the Vite builds (the browser bundle and the SSR entry). Nitro re-bundles the server with its own Rollup, so `.output/server/chunks/**` (routes, plugins, Nitro itself) never passes through it: those bundles stay without a debug-ID and their maps are neither uploaded nor deleted, with a green build.

Set `sourceMaps` to cover that output. After Nitro finishes, the module runs `bugsee-cli` over Nitro's server output directory (`.output/server` for the default preset; production builds only, never `nuxt dev` or `nuxi generate`): every bundle with a map is stamped, its map uploaded, and the maps are deleted (`deleteMaps: false` keeps them). `appToken` defaults to the one above; `BUGSEE_APP_TOKEN` or `sourceMaps.appToken` overrides it.

```ts
export default defineNuxtConfig({
  modules: ["@bugsee/nuxt"],
  bugsee: { appToken: process.env.BUGSEE_TOKEN, sourceMaps: true },
  sourcemap: { client: true, server: true },
  vite: { plugins: [bugseeVitePlugin({ registerBuild: false })] }, // browser maps
});
```

The browser build goes through `bugseeVitePlugin`: when your Nuxt config leaves its source maps off, the plugin turns them on only to upload them, and removes them from the output after the upload attempt even if it fails (`failOnError: false`); maps you enabled via `sourcemap.client` are never touched. The server step above only uploads and deletes maps you enabled yourself (`sourcemap.server`).

Presets that package the output in their own `compiled` hook (for example `azure-functions` zips it) run before this step, so their archive holds the unstamped bundles and the maps. A failed upload is reported and does not fail the build unless `failOnError: true`; the one exception is a size-check FAIL (`sizeCheck` / `BUGSEE_SIZE_CHECK_*`), which always does.

## Links

- Repository: https://github.com/bugsee/bugsee-javascript/tree/main/packages/nuxt
- Bugsee: https://bugsee.com

## License

MIT. See the LICENSE file.
