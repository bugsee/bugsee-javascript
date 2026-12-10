# @bugsee/solid

SolidJS adapter for the Bugsee SDK: reports errors from Solid's error primitives and names navigations after the matched @solidjs/router route, for apps running in the browser.

Part of the Bugsee JavaScript SDK (public beta, 0.1.0-beta.x).

Install this package directly in SolidJS apps, on its own: it depends on `@bugsee/bugsee` and re-exports it, so `launch()` and the adapter API come from this one package.

## Install

```sh
npm install @bugsee/solid
# or
pnpm add @bugsee/solid
# or
yarn add @bugsee/solid
```

Peer dependencies: `solid-js` >= 1.6 and `@solidjs/router` >= 0.10 (both optional).

## Usage

Launch Bugsee as early as possible, at the top of your entry module. In the browser `launch()` returns a Promise of the client. Await it only if you need the client right away.

```tsx
// index.tsx
import { launch } from "@bugsee/solid";

launch("YOUR_APP_TOKEN");
```

Solid hands errors to a callback, so pass Bugsee's reporter to Solid's own error seam:

```tsx
// App.tsx
import { ErrorBoundary } from "solid-js";
import { solidErrorHandler } from "@bugsee/solid";

const report = solidErrorHandler();

<ErrorBoundary fallback={(err) => { report(err); return <Crashed />; }}>
  <App />
</ErrorBoundary>;
```

`catchError(() => <App />, solidErrorHandler())` works the same way (Solid 1.x). These seams catch synchronous render and reactive errors. Asynchronous and event-handler errors are covered by the SDK's global error capture.

#### Solid 2

`solid-js@2` removed `ErrorBoundary` and `catchError`; `Errored` replaces them and passes its fallback an error **accessor**, so call it:

```tsx
import { Errored } from "solid-js";
import { solidErrorHandler } from "@bugsee/solid";

const report = solidErrorHandler();

<Errored fallback={(err) => { report(err()); return <Crashed />; }}>
  <App />
</Errored>;
```

Passing the accessor itself (`report(err)`) would report a function, not the error.

### Route naming (@solidjs/router)

```ts
import { useCurrentMatches } from "@solidjs/router";
import { createEffect } from "solid-js";
import { setRouteNameFromSolidMatches } from "@bugsee/solid";

const matches = useCurrentMatches();
createEffect(() => setRouteNameFromSolidMatches(matches()));
```

With `@solidjs/router@2` the hook is `useRouteMatches`, and with `solid-js@2` `createEffect` takes a compute function and an effect function:

```ts
import { useRouteMatches } from "@solidjs/router";
import { createEffect } from "solid-js";
import { setRouteNameFromSolidMatches } from "@bugsee/solid";

const matches = useRouteMatches();
createEffect(matches, (m) => setRouteNameFromSolidMatches(m));
```

### Component names in minified builds (optional)

Install the Babel plugin so clicks and errors are attributed to the component that rendered them, even after minification:

```sh
npm install --save-dev @bugsee/babel-plugin-component-annotate
```

```js
// babel.config.js
module.exports = {
  plugins: [["@bugsee/babel-plugin-component-annotate"]],
};
```

With `vite-plugin-solid`, put it in the plugin's Babel options: `solid({ babel: { plugins: ["@bugsee/babel-plugin-component-annotate"] } })`. It runs before Solid's JSX transform and bakes the attribute into the compiled template.

## Options

`launch(appToken, options)` accepts the SDK launch options. The most relevant ones in the browser:

- `captureLogs`: capture console output (default `true`).
- `captureNetwork`: capture network requests (default `true`).
- `maxRecordingTime`: seconds of recording to keep (default `60`).
- `replay`: session replay settings, or `false` to turn replay off.
- `captureInteractions`: capture user interactions (default `true`).

This package installs `@bugsee/bugsee` for you and re-exports everything from it, so you do not install or import it separately.

## Links

- Repository: https://github.com/bugsee/bugsee-javascript/tree/main/packages/solid
- Bugsee: https://bugsee.com

## License

MIT. See the LICENSE file.
