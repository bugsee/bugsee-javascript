// Unhandled promise rejections under REAL zone.js, with the Angular adapter's handler built (it installs the zone rejection observer):
// raised in the root zone / outside the Angular zone (zone.js swallows them: no window `unhandledrejection` ever fires), inside an
// "NgZone" (its onHandleError reaches the ErrorHandler: ONE report), as a NATIVE promise (the window event: ONE report) and, on
// `?wrap=1` (zone.js's wrapping mode, which DOES dispatch the window event), ONE report as well. Run by
// `test/zone-rejection.browser.e2e.ts`.

import { createAngularErrorHandler, launch } from '@bugsee/angular';

interface ZoneLike {
  root: { run(fn: () => void): void };
  current: {
    fork(spec: {
      name: string;
      onHandleError: (d: unknown, c: unknown, t: unknown, e: unknown) => boolean;
    }): { run(fn: () => void): void };
  };
}
interface E2EWindow extends Window {
  __E2E__: {
    state: 'running' | 'done' | 'failed';
    error?: string;
    sdkErrors: string[];
    zone?: boolean;
    /** `Promise` is still zone.js's own after launch, and `Zone.assertZonePatched()` (Angular's NgZone calls it) does not throw. */
    zonePatchedAfterLaunch?: boolean;
  };
  __E2E_COLLECTOR__?: string;
  __E2E_SETTLE__?: () => Promise<void>;
  Zone?: ZoneLike & { assertZonePatched?: () => void };
  __zone_symbol__Promise?: PromiseConstructor;
}
const w = window as unknown as E2EWindow;
const bridge: E2EWindow['__E2E__'] = { state: 'running', sdkErrors: [] };
w.__E2E__ = bridge;
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// App-raised STACKLESS rejections, each from its own named function so the report's call site can be told apart (issue #634).
function originFromExecutor(): void {
  void new Promise((_resolve, reject) => reject('zr-origin-executor'));
}
function originFromStatic(): void {
  void Promise.reject('zr-origin-static');
}
function originFromNull(): void {
  void new Promise((_resolve, reject) => reject(null));
}
function originFromWithResolvers(): void {
  const { reject } = (
    Promise as unknown as { withResolvers: () => { reject: (r: unknown) => void } }
  ).withResolvers();
  reject('zr-origin-resolvers');
}
function originFromChain(): void {
  // the unhandled link is the LAST of a chain: zone.js records each link, the derived ones from its own drain
  void Promise.reject('zr-origin-chain')
    .then(() => 1)
    .then(() => 2);
}
function originFromMethod(): void {
  // the resolver is called as a METHOD (V8 names zone.js's frame `Object.reject`, not `reject`)
  const deferred = {} as { settle?: (r: unknown) => void };
  void new Promise((_resolve, reject) => {
    deferred.settle = reject;
  });
  deferred.settle?.('zr-origin-method');
}
function originFromThrow(): void {
  void new Promise(() => {
    throw 'zr-origin-throw';
  });
}
function originFromThen(): void {
  // raised from zone.js's own microtask drain: there is no call site to give
  void Promise.resolve().then(() => {
    throw 'zr-origin-then';
  });
}
function originFromObject(): void {
  void new Promise((_resolve, reject) => reject({ zrOriginObject: 1 }));
}

async function main(): Promise<void> {
  const promiseBeforeLaunch = Promise;
  const endpoint = w.__E2E_COLLECTOR__;
  if (endpoint === undefined || endpoint === '') throw new Error('__E2E_COLLECTOR__ is not set');
  const client = await launch('e2e-app-token', {
    endpoint,
    appVersion: '1.0.0',
    appBuild: '1',
    persist: false,
    recover: false,
    limitDetectedReports: false,
    onError: (e: unknown) => bridge.sdkErrors.push(String(e)),
  });
  w.__E2E_SETTLE__ = async () => {
    await pause(300);
    await client.flush(15_000);
  };
  const Zone = w.Zone;
  if (Zone === undefined) throw new Error('zone.js is not loaded');
  bridge.zone = true;
  try {
    Zone.assertZonePatched?.();
    bridge.zonePatchedAfterLaunch = Promise === promiseBeforeLaunch;
  } catch {
    bridge.zonePatchedAfterLaunch = false;
  }
  // Angular's ErrorHandler, as the application wires it.
  const handler = createAngularErrorHandler({ delegate: { handleError: () => undefined } });
  const wrapped = new URLSearchParams(location.search).get('wrap') === '1';

  if (wrapped) {
    Zone.root.run(() => void Promise.reject(new Error('zr-wrapped')));
    await pause(400);
    // a PRIMITIVE reason (no same-object dedup: whatever double report the wrapping mode can cause shows)
    Zone.root.run(() => void Promise.reject('zr-wrapped-string'));
    await pause(400);
  } else {
    // outside the Angular zone: the root zone, a Error, then a primitive
    Zone.root.run(() => void Promise.reject(new Error('zr-root')));
    await pause(400);
    Zone.root.run(() => void Promise.reject('zr-string-reason'));
    await pause(400);
    // a STACKLESS Error (stripped, or from a platform API): it must not be given zone.js's drain loop as its call site
    Zone.root.run(() => {
      const stackless = new Error('zr-stackless');
      stackless.stack = '';
      void Promise.reject(stackless);
    });
    await pause(400);
    // DOM Events as the reason: a plain Event, and an ErrorEvent carrying a thrown error (it must keep that error's own stack)
    Zone.root.run(() => void Promise.reject(new Event('zr-event')));
    await pause(400);
    Zone.root.run(
      () =>
        void Promise.reject(
          new ErrorEvent('error', {
            error: new Error('zr-errorevent'),
            message: 'zr-errorevent-msg',
          }),
        ),
    );
    await pause(400);
    Zone.root.run(originFromExecutor);
    await pause(400);
    Zone.root.run(originFromStatic);
    await pause(400);
    Zone.root.run(originFromNull);
    await pause(400);
    Zone.root.run(originFromWithResolvers);
    await pause(400);
    Zone.root.run(originFromObject);
    await pause(400);
    Zone.root.run(originFromChain);
    await pause(400);
    Zone.root.run(originFromMethod);
    await pause(400);
    Zone.root.run(originFromThrow);
    await pause(400);
    Zone.root.run(originFromThen);
    await pause(400);
    // inside an "NgZone": onHandleError hands the error to the ErrorHandler and reports it handled (returns false)
    const ngZone = Zone.current.fork({
      name: 'angular',
      onHandleError: (_d, _c, _t, error) => {
        handler.handleError(error);
        return false;
      },
    });
    ngZone.run(() => void Promise.reject(new Error('zr-in-zone')));
    await pause(400);
    ngZone.run(() => void new Promise((_resolve, reject) => reject('zr-origin-in-zone')));
    await pause(400);
    // a NATIVE promise (zone.js keeps the engine's constructor under this symbol): the browser's own event
    const Native = w.__zone_symbol__Promise;
    if (Native === undefined) throw new Error('no native Promise symbol');
    void Native.reject(new Error('zr-native'));
    await pause(400);
    // ...and a native PRIMITIVE: the shape `@bugsee/browser` gives an unlocatable rejection (the reference the zone report must match)
    void Native.reject('zr-native-string');
    await pause(400);
    void Native.reject(new Event('zr-native-event'));
    await pause(400);
  }
  await client.flush(15_000);
}

main().then(
  () => {
    bridge.state = 'done';
  },
  (err: unknown) => {
    bridge.error = String(err);
    bridge.state = 'failed';
  },
);
