import {
  guarded,
  neverThrow,
  type RouteNamingOptions,
  readCallerOptions,
  setRouteName,
  setViewName,
} from '@bugsee/web-adapter';

// The @bugsee/react ROUTER NAMING integration (the two-phase naming seam).
// On a navigation, react-router knows the matched route PATTERN (`/users/:id`); read it from the
// `matchRoutes()` result and REFINE the active navigation transaction (opened raw-URL by the navigation
// source) via the shared `setRouteName` seam. A STRUCTURAL PEER over the match shape — no react-router import
// (the app passes its `matchRoutes(routes, location)` output), so this stays version-agnostic + unit-testable.

// Re-export the shared route-naming seam + options (API stability — the generic primitives any router uses).
export { type RouteNamingOptions, setRouteName } from '@bugsee/web-adapter';

/** The minimal match shape we read — structurally matches a react-router `matchRoutes()` result element. */
export interface RouteMatchLike {
  route?: { path?: string; Component?: unknown; element?: unknown };
}

/** The display name of a React component TYPE: a function's `displayName` or `name`; for a `memo` / `forwardRef` /
 *  `lazy` wrapper (an object), its `displayName`, else the wrapped function's name. Undefined for a host element
 *  type (a string such as `'div'`), which is not a component. */
function componentTypeName(type: unknown): string | undefined {
  if (typeof type !== 'function' && (typeof type !== 'object' || type === null)) return undefined;
  const t = type as {
    displayName?: unknown;
    name?: unknown;
    render?: { displayName?: unknown; name?: unknown };
    type?: { displayName?: unknown; name?: unknown };
  };
  const name =
    t.displayName ??
    t.name ??
    t.render?.displayName ??
    t.render?.name ??
    t.type?.displayName ??
    t.type?.name;
  return typeof name === 'string' && name !== '' ? name : undefined;
}

/**
 * The component name of the page a navigation committed to (the `view` trace, best effort): the DEEPEST match's route
 * `Component`, or the `type` of its `element` (react-router data routes; a `lazy` route has its `Component` once resolved).
 * A pathless layout parent does not name the page. Undefined when there is none; whether the name is obtainable
 * (not minified) is decided by `setViewName`.
 */
export function viewNameFromMatches(
  matches: readonly RouteMatchLike[] | null | undefined,
): string | undefined {
  return neverThrow(() => {
    if (!matches || matches.length === 0) return undefined;
    const route = matches[matches.length - 1]?.route;
    const element = route?.element as { type?: unknown } | null | undefined;
    return componentTypeName(route?.Component) ?? componentTypeName(element?.type);
  });
}

/**
 * Build the parameterized route pattern from a react-router `matchRoutes()` result: join the matched routes'
 * non-empty path segments into one path (`/users/:id`), normalizing slashes. Pathless / layout / index
 * routes contribute nothing. Returns `'/'` for the root route, or `undefined` when no usable path is present.
 */
export function routePatternFromMatches(
  matches: readonly RouteMatchLike[] | null | undefined,
): string | undefined {
  // CONTAINED, like the identical extraction in @bugsee/solid and @bugsee/vue — and unlike them, this one
  // was not, which is the defect this guard closes. `matches` is HOST-supplied (whatever the app hands
  // `matchRoutes()` back, or hands this public export directly): a non-array is not iterable, and a proxied
  // or exotic match throws on a plain property read. Both escaped into `instrumentRouterMatches`, which is
  // documented as "call on each navigation" and therefore runs inside the app's own navigation effect — so
  // the SDK broke the host's route change, exactly what the rule forbids. Failing to NAME a route
  // must cost the name and nothing else.
  return neverThrow(() => {
    if (!matches || matches.length === 0) return undefined;
    const segments: string[] = [];
    for (const m of matches) {
      const path = m.route?.path;
      if (path === undefined || path === '') continue; // pathless / layout / index route
      const trimmed = path.replace(/^\/+|\/+$/g, ''); // strip leading/trailing slashes for the join
      if (trimmed !== '') segments.push(trimmed);
    }
    if (segments.length === 0) {
      // root route, else nothing usable
      return matches.some((m) => m.route?.path === '/') ? '/' : undefined;
    }
    return `/${segments.join('/')}`;
  });
}

/**
 * react-router glue: refine the active navigation to the matched route PATTERN. Call on each
 * navigation with `matchRoutes(routes, location)`. A no-op when there is no usable pattern.
 */
export function instrumentRouterMatches(
  matches: readonly RouteMatchLike[] | null | undefined,
  options: RouteNamingOptions = {},
): void {
  const pattern = routePatternFromMatches(matches);
  if (pattern !== undefined) setRouteName(pattern, options);
  setViewName(viewNameFromMatches(matches), 'react', options);
}

/** The minimal react-router DATA router shape we touch — structurally matches a `createBrowserRouter(...)` /
 *  `createHashRouter(...)` / `createMemoryRouter(...)` result: the current `state` (whose `matches` each carry
 *  the matched `route.path`) + a `subscribe(listener) => unsubscribe` for state changes. No react-router
 *  import → version-agnostic across react-router v6.4+ / v7. */
export interface ReactDataRouterLike {
  state: { matches?: readonly RouteMatchLike[] };
  subscribe: (listener: (state: { matches?: readonly RouteMatchLike[] }) => void) => () => void;
}

/** Auto-instrument a react-router DATA router (`createBrowserRouter` & friends): name the CURRENT route now,
 *  then refine the active navigation transaction to the matched route PATTERN on every navigation — the
 *  data-router parallel to Vue's `instrumentVueRouter` (wire once, self-subscribing; no per-navigation call,
 *  no hook/renderer). The app passes its router instance IN, so the SDK never imports react-router. Returns
 *  the router's unsubscribe function for teardown. A no-op per navigation when there is no usable pattern. */
export function instrumentReactRouter(
  router: ReactDataRouterLike,
  givenOptions: RouteNamingOptions = {},
): () => void {
  // Read ONCE, guarded (round 20): `options.onError` (the guards' own sink, below) was read RAW, so `null` or a revoked Proxy threw out
  // of app setup.
  const options = readCallerOptions<RouteNamingOptions>('instrumentReactRouter', givenOptions);
  // CONTAINED. Everything this touches is HOST-supplied — `router.state` and `router.subscribe` — and it
  // runs during app setup, where a throw takes the whole mount down rather than costing one report.
  //
  // `apply` is guarded separately because the router calls it back on every navigation, long after this
  // function returned. That guard is REDUNDANT TODAY and is kept deliberately: `setRouteName` already
  // contains itself and `routePatternFromMatches` is pure, so a mutation removing this `guarded` survives
  // the suite — verified, not assumed. It stays because the rule is enforced by construction at every
  // host callback rather than re-derived from what the current callee happens to do (the same reasoning
  // recorded for Solid's seam guard). Anything added to `apply` that is not itself contained needs it.
  const apply = guarded((state: { matches?: readonly RouteMatchLike[] }): void => {
    const pattern = routePatternFromMatches(state?.matches);
    if (pattern !== undefined) setRouteName(pattern, options);
    setViewName(viewNameFromMatches(state?.matches), 'react', options);
  }, options.onError);
  // Always return a callable unsubscribe: React calls it as an effect cleanup, so handing back `undefined`
  // would turn an SDK failure into a "destroy is not a function" crash on the NEXT unmount.
  return (
    neverThrow(() => {
      apply(router.state); // name the current route now (refines the active pageload transaction)
      return router.subscribe(apply);
    }, options.onError) ?? (() => {})
  );
}
