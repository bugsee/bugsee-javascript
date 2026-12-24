# @bugsee/svelte

Svelte and SvelteKit adapter for the Bugsee SDK: a `handleError` hook that reports client errors and route naming from SvelteKit navigation, for apps running in the browser.

Part of the Bugsee JavaScript SDK (public beta, 0.1.0-beta.x).

Install this package directly in Svelte or SvelteKit apps, on its own: it depends on `@bugsee/bugsee` and re-exports it, so `launch()` and the adapter API come from this one package. For SvelteKit with server-side code, prefer [`@bugsee/sveltekit`](https://github.com/bugsee/bugsee-javascript/tree/main/packages/sveltekit), which covers client and server.

## Install

```sh
npm install @bugsee/svelte
# or
pnpm add @bugsee/svelte
# or
yarn add @bugsee/svelte
```

Peer dependencies: `svelte` >= 4 and `@sveltejs/kit` >= 2 (both optional).

## Usage

Launch Bugsee as early as possible, at the top of your entry module. In the browser `launch()` returns a Promise of the client. Await it only if you need the client right away.

```ts
// src/main.ts
import { launch } from "@bugsee/svelte";

launch("YOUR_APP_TOKEN");
```

In SvelteKit, wire the client error hook:

```ts
// src/hooks.client.ts
import { handleErrorWithBugsee } from "@bugsee/svelte";

export const handleError = handleErrorWithBugsee();
```

`handleErrorWithBugsee(appHandler?)` calls your own handler if you pass one and reports the error (with its route id) once that handler settles: handled if it returned, unhandled if it threw or rejected (a handler that never settles files nothing). Without a handler the report is unhandled.

### Route naming (SvelteKit)

Name the active navigation after the route id. Wire it once, after mount:

```ts
import { afterNavigate } from "$app/navigation";
import { instrumentSvelteKitNavigation } from "@bugsee/svelte";

afterNavigate(instrumentSvelteKitNavigation());
```

### Component names in minified builds (optional)

Install the Svelte preprocessor so clicks and errors are attributed to the component that rendered them, even after minification:

```sh
npm install --save-dev @bugsee/svelte-plugin-component-annotate
```

```js
// svelte.config.js
import { componentAnnotatePreprocessor } from "@bugsee/svelte-plugin-component-annotate";

export default {
  preprocess: [componentAnnotatePreprocessor()],
};
```

On SvelteKit 3 there is no `svelte.config.js`; pass `preprocess` to the `sveltekit()` Vite plugin instead (see the [`@bugsee/sveltekit` README](../sveltekit/README.md)).

## Options

`launch(appToken, options)` accepts the SDK launch options. The most relevant ones in the browser:

- `captureLogs`: capture console output (default `true`).
- `captureNetwork`: capture network requests (default `true`).
- `maxRecordingTime`: seconds of recording to keep (default `60`).
- `replay`: session replay settings, or `false` to turn replay off.
- `captureInteractions`: capture user interactions (default `true`).

This package installs `@bugsee/bugsee` for you and re-exports everything from it, so you do not install or import it separately.

## Links

- Repository: https://github.com/bugsee/bugsee-javascript/tree/main/packages/svelte
- Bugsee: https://bugsee.com

## License

MIT. See the LICENSE file.
