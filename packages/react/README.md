# @bugsee/react

React adapter for the Bugsee SDK: an error boundary, React 19 root error handlers, a render profiler and react-router route naming for apps running in the browser.

Part of the Bugsee JavaScript SDK (public beta, 0.1.0-beta.x).

Install this package directly in React (and Preact) apps, on its own: it depends on `@bugsee/bugsee` and re-exports it, so `launch()` and the adapter API come from this one package.

## Install

```sh
npm install @bugsee/react
# or
pnpm add @bugsee/react
# or
yarn add @bugsee/react
```

Peer dependency: `react` >= 18.

## Usage

Launch Bugsee as early as possible, at the top of your entry module. In the browser `launch()` returns a Promise of the client. Await it only if you need the client right away.

```tsx
// main.tsx
import { launch } from "@bugsee/react";

launch("YOUR_APP_TOKEN");
```

Wrap your app in the error boundary. A render error is reported with the React component stack and the fallback is shown.

```tsx
// App.tsx
import { BugseeErrorBoundary } from "@bugsee/react";

<BugseeErrorBoundary fallback={<Crashed />}>
  <App />
</BugseeErrorBoundary>;
```

A boundary that renders a `fallback` is reported as a HANDLED error; one without a rendered fallback is reported UNHANDLED (`handled: false`, still an `error` report, never a crash). A function `fallback` always counts as rendered (what it returns is not known up front); pass `handled` to override either way. Reports carry the mechanism `react.error_boundary`.

A higher-order component is available as well:

```tsx
import { withBugseeErrorBoundary } from "@bugsee/react";

export default withBugseeErrorBoundary(App, { fallback: <Crashed /> });
```

For React 19 root-level error callbacks, pass the handlers to `createRoot` or `hydrateRoot`:

```tsx
import { createRoot } from "react-dom/client";
import { createBugseeErrorHandlers } from "@bugsee/react";

createRoot(document.getElementById("root")!, createBugseeErrorHandlers()).render(<App />);
```

`onUncaughtError` reports UNHANDLED (mechanism `react.root_error`) unless you pass your own callback, which then counts as the recovery path: `createBugseeErrorHandlers({ onUncaughtError, onCaughtError })` chains yours AFTER the report (`onUncaughtError` synchronously; `onCaughtError` one microtask after React calls it, after its deferred report, so a test asserting on it needs to await a microtask) (spreading your own callback over the returned object would replace the SDK handler). `onCaughtError` fires for an error a boundary caught, so it reports handled; it files one microtask after React calls it, so a `BugseeErrorBoundary` in the same tree files its own report first and keeps its own classification (for a thrown primitive such as `throw 'x'` this holds when the boundary and `createBugseeErrorHandlers` use the same `getClient` function, or both the default: React 19 names the catching boundary, and with differing resolvers the reports may reach different clients, so both file).

### Route naming (react-router)

Name the active navigation after the matched route pattern (`/users/:id`) instead of the concrete URL. With a data router, wire it once:

```tsx
import { createBrowserRouter } from "react-router-dom";
import { instrumentReactRouter } from "@bugsee/react";

const router = createBrowserRouter(routes);
instrumentReactRouter(router);
```

With a declarative router, call `instrumentRouterMatches(matchRoutes(routes, location))` on each navigation.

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

### Preact

Preact (10+) works through this package via `preact/compat`. Alias `react` and `react-dom` to `preact/compat` in your bundler, as a Preact app already does, and use `@bugsee/react` as is. Under Preact the report carries the error but no React component stack. `preact/compat` has no `Profiler`, so `BugseeProfiler` renders its children and records each `ui.render` span from its own post-commit measurement (marked `ui.render_source: fallback`).

## Options

`launch(appToken, options)` accepts the SDK launch options. The most relevant ones in the browser:

- `captureLogs`: capture console output (default `true`).
- `captureNetwork`: capture network requests (default `true`).
- `maxRecordingTime`: seconds of recording to keep (default `60`).
- `replay`: session replay settings, or `false` to turn replay off.
- `captureInteractions`: capture user interactions.

This package installs `@bugsee/bugsee` for you and re-exports everything from it, so you do not install or import it separately.

## Links

- Repository: https://github.com/bugsee/bugsee-javascript/tree/main/packages/react
- Bugsee: https://bugsee.com

## License

MIT. See the LICENSE file.
