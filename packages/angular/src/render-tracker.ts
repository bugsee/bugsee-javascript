import {
  type AdapterClientOptions,
  readCallerOptions,
  recordRenderSpan,
  resolveTimeOrigin,
} from '@bugsee/web-adapter';

// @bugsee/angular RENDER SPANS (frontend-adapters depth pass — the Angular counterpart to React's <Profiler>
// / Vue's render mixin). A per-component tracker that records a `ui.render` 'mount' span on the active
// transaction, bracketing a component's `ngOnInit` (init, before the view exists) → `ngAfterViewInit` (the
// view + its children are initialized). A STRUCTURAL PEER — NO `@angular/core` import: the app owns the
// lifecycle hooks and calls `start()`/`end()` from them, so this stays version-agnostic AND avoids the
// Angular-Package-Format (ng-packagr) build a real `@Directive` would require to work in a consumer's AOT
// build. OPT-IN per component; observe-only + a no-op when no transaction is active / no SDK.
//
//   @Component(...)
//   export class UserProfileComponent implements OnInit, AfterViewInit {
//     private readonly render = createBugseeRenderTracker('UserProfile');
//     ngOnInit() { this.render.start(); }
//     ngAfterViewInit() { this.render.end(); }
//   }

export interface AngularRenderTrackerOptions extends AdapterClientOptions {
  /** Injectable epoch-ms clock. Default `performance.timeOrigin + performance.now()`. */
  now?: () => number;
}

/** A per-component render tracker: `start()` in ngOnInit, `end()` in ngAfterViewInit. */
export interface BugseeRenderTracker {
  start(): void;
  end(): void;
}

// Not `(perf?.timeOrigin ?? 0) + …`: `??` only replaces `null`/`undefined`, so a NaN (or, via an unchecked
// cast, a non-number) `timeOrigin` sailed through and poisoned the span's wire timestamps into NaN. And a
// literal 0 fared no better — this span nests under a transaction whose own start time is a real epoch
// value (Date.now()-based), so a 0 origin stamped the span ~1970 inside it. `resolveTimeOrigin` (from
// @bugsee/util, via the web-adapter re-export) screens both and reconstructs a usable-if-imprecise origin
// from a live wall-clock reading when the host's own is unusable.
const defaultNow = (): number => {
  const perf = (globalThis as { performance?: { now?: () => number; timeOrigin?: unknown } })
    .performance;
  return (perf?.now?.() ?? 0) + resolveTimeOrigin(perf);
};

/** Create a render tracker for a component. Records ONE `ui.render` 'mount' span per start→end pair. */
export function createBugseeRenderTracker(
  componentName: string,
  givenOptions: AngularRenderTrackerOptions = {},
): BugseeRenderTracker {
  // Read ONCE, guarded (round 23): read raw, a revoked Proxy or a throwing getter threw out of the component's field initialiser.
  const options = readCallerOptions<AngularRenderTrackerOptions>(
    'createBugseeRenderTracker',
    givenOptions,
    ['now', 'getClient', 'onError'],
  );
  const now = options.now ?? defaultNow;
  let startMs: number | undefined;
  return {
    start(): void {
      startMs = now();
    },
    end(): void {
      if (startMs === undefined) return; // end() with no matching start() — nothing to record
      const start = startMs;
      startMs = undefined; // consume the start (a second end() is a no-op)
      recordRenderSpan(
        { name: componentName, startTimestampMs: start, endTimestampMs: now(), phase: 'mount' },
        { getClient: options.getClient, onError: options.onError },
      );
    },
  };
}
