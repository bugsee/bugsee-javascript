# @bugsee/remix

Remix and React Router v7/v8 adapter for the Bugsee SDK: server error reporting through `handleError` in `entry.server`, and browser capture through `entry.client`.

Part of the Bugsee JavaScript SDK (public beta, 0.1.0-beta.x).

Install this package directly in Remix and React Router v7 or v8 (framework mode) apps. It is a single install: it bundles the browser and Node.js SDKs and re-exports the React adapter from `@bugsee/remix/client`.

## Install

```sh
npm install @bugsee/remix
# or
pnpm add @bugsee/remix
# or
yarn add @bugsee/remix
```

Optional peer dependency: `react` >= 18. Server code requires Node.js 18 or newer.

## Usage

Current React Router and Remix templates omit `entry.client.tsx` and `entry.server.tsx`. Generate them first with `npx react-router reveal` (React Router) or `npx remix reveal entry.client` / `npx remix reveal entry.server` (Remix v2).

### Server

Launch Bugsee on the server and export `handleError` so unhandled server errors are reported.

```tsx
// app/entry.server.tsx
import { registerServer } from "@bugsee/remix/server";

registerServer(process.env.BUGSEE_TOKEN!);

export { handleError } from "@bugsee/remix";
```

`registerServer` returns the started client directly.

### Client

Launch the browser SDK at the top of `entry.client` and pass `bugseeOnError` to the router so React errors are reported with their component stack.

```tsx
// app/entry.client.tsx (React Router v7/v8, Vite)
import { registerClient, bugseeOnError } from "@bugsee/remix/client";

registerClient(import.meta.env.VITE_BUGSEE_TOKEN);

hydrateRoot(document, <HydratedRouter onError={bugseeOnError} />);
```

`registerClient` returns a Promise of the client.

`import.meta.env` is only defined when a Vite-based build replaces it, which covers React Router v7/v8. Remix v2 with Vite also works: keep `<RemixBrowser />` in your `entry.client`, call `registerClient(import.meta.env.VITE_BUGSEE_TOKEN)` before hydrating, and use the `ErrorBoundary` setup below. The Remix v2 classic compiler (`remix build` without Vite) leaves `import.meta.env` verbatim, so in the browser `import.meta.env.VITE_BUGSEE_TOKEN` throws a `TypeError` and hydration never starts. In that case pass the token from the root `loader` through an inline `window.ENV` script placed before `<Scripts />`:

```tsx
// app/root.tsx (Remix v2, classic compiler)
import { json } from "@remix-run/node";
import { Outlet, Scripts, useRouteLoaderData } from "@remix-run/react";
import type { ReactNode } from "react";

export async function loader() {
  return json({ ENV: { BUGSEE_TOKEN: process.env.BUGSEE_TOKEN } });
}

// Layout also wraps the root ErrorBoundary, so the script is present on error renders too.
export function Layout({ children }: { children: ReactNode }) {
  const data = useRouteLoaderData<typeof loader>("root");
  return (
    <html lang="en">
      <body>
        {children}
        <script
          dangerouslySetInnerHTML={{
            __html: `window.ENV = ${JSON.stringify(data?.ENV ?? {}).replace(/</g, "\\u003c")};`,
          }}
        />
        <Scripts />
      </body>
    </html>
  );
}

export default function App() {
  return <Outlet />;
}
```

```tsx
// app/entry.client.tsx (Remix v2, classic compiler)
import { registerClient } from "@bugsee/remix/client";
import { RemixBrowser } from "@remix-run/react";
import { startTransition } from "react";
import { hydrateRoot } from "react-dom/client";

declare global {
  interface Window {
    ENV?: { BUGSEE_TOKEN?: string };
  }
}

// Root loader data is absent when the root loader does not run or throws (for example an unmatched
// URL). Guard the read so hydration still starts; Bugsee is simply not launched in that tab.
const token = window.ENV?.BUGSEE_TOKEN;
if (token) registerClient(token);

startTransition(() => {
  hydrateRoot(document, <RemixBrowser />);
});
```

The app token is a public client identifier, so exposing it to the browser is expected. Escaping `<` keeps the serialized value from closing the script tag.

The classic-compiler snippet reads `process.env.BUGSEE_TOKEN` on the server, so no `VITE_` prefix is needed. Keep your existing `<head>`, `<Meta />`, `<Links />` and `<ScrollRestoration />` inside `Layout`; the snippet only shows the parts that matter here. If your template has no `Layout` export (older Remix v2), put the same `<script>` before `<Scripts />` in your root component.

### Remix v2

Remix v2 has no `onError` prop. Call `captureRemixErrorBoundaryError` from your root `ErrorBoundary`. Expected control flow (404s, redirects, thrown responses) is skipped.

```tsx
import { captureRemixErrorBoundaryError } from "@bugsee/remix/client";
import { useRouteError } from "@remix-run/react";

export function ErrorBoundary() {
  captureRemixErrorBoundaryError(useRouteError());
  return <RootError />;
}
```

## Options

Both `registerServer(appToken, options)` and `registerClient(appToken, options)` accept the SDK launch options. The most relevant ones:

- Server: `instrumentIncomingRequests` (default `true`), `captureLocalVariables` (default `false`), `detectHangs` (default `true`).
- Client: `captureLogs`, `captureNetwork`, `maxRecordingTime` (seconds, default `60`), `replay` (or `false` to turn replay off).

## CPU profiling header

The browser CPU profiler (`profiling: true` in the client options) only works when the page is served with `Document-Policy: js-profiling`; otherwise the browser refuses the `Profiler` constructor and the SDK reports one error and leaves profiling off. In `entry.server`, after `Content-Type` is set on the response headers, call `addBugseeDocumentPolicy(responseHeaders, { jsProfilingDocumentPolicy: true })` (React Router 7 and Remix v2 both pass `responseHeaders` to `handleRequest`). It returns whether the header is now present. Only boolean `true` turns it on (any other value stays off). It is off by default: the header is never added unless you ask. It is appended to a `Document-Policy` the response already has, never overwriting it (an existing `js-profiling` member, including `js-profiling=?0`, is kept as written), and goes on HTML documents only, not on JSON, assets or redirects. It is decided by the `Content-Type` in the headers you pass, so call it after setting that (`text/html`), and only for document responses (call it from `handleRequest`, not from resource routes).

## Links

- Repository: https://github.com/bugsee/bugsee-javascript/tree/main/packages/remix
- Bugsee: https://bugsee.com

## License

MIT. See the LICENSE file.
