// The application's `catch (e) { logException(e); throw e }` and its relatives, in a REAL page (round 15, finding 5). Each case reports
// ONE thrown object twice (logException, then the window `error` detector); it must be ONE report, an unhandled error (#659), on every engine.
// WebKit runs the queued microtasks before it fires the window `error` event, so without the browser's one-task hold the logged report was
// already being assembled and the window error was filed beside it. Run by `test/catch-log-rethrow.browser.e2e.ts`.
//
// `?case=main` runs the plain cases (and, on a page that loaded zone.js first, the zone ones); `?case=eval` logs errors thrown by code
// run through `eval` / `new Function` (their frames name the origin script, whose URL carries a token on that page). `?case=veto` runs
// the vetoes: only an explicit null from `before` vetoes, and it stands for the object.

import { launch } from '@bugsee/browser';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';

interface E2EWindow extends Window {
  __E2E__: {
    state: 'running' | 'done' | 'failed';
    error?: string;
    sdkErrors: string[];
    /** ms an awaited logException took to resolve (logged, not asserted: a loaded machine stretches it). */
    awaitedMs?: number;
    /** The awaited logException resolved while nothing had flushed the client (its hold released itself: one task). */
    awaitedUnflushed?: boolean;
    zone?: boolean;
  };
  __E2E_COLLECTOR__?: string;
  __E2E_SETTLE__?: () => Promise<void>;
  Zone?: {
    current: {
      fork(spec: {
        name: string;
        onHandleError: (d: unknown, c: unknown, t: unknown, e: unknown) => boolean;
      }): { run(fn: () => void): void };
      run(fn: () => void): void;
    };
  };
}
const w = window as unknown as E2EWindow;
const bridge: E2EWindow['__E2E__'] = { state: 'running', sdkErrors: [] };
w.__E2E__ = bridge;

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type Client = Awaited<ReturnType<typeof launch>>;
let client: Client | undefined;
/** Set once anything asks the client to flush (the release a hold would otherwise wait for). */
let flushed = false;

// The application's OWN error listener, registered before the SDK's (an app's error reporting set up at boot): it logs what it is told
// to, and the SDK's detector meets the same object right after it, in the same dispatch.
window.addEventListener('error', (event) => {
  const error = (event as ErrorEvent).error as { appLogs?: boolean } | undefined;
  if (error?.appLogs === true) void client?.logException(error);
});

const appLogged = (message: string): Error => Object.assign(new Error(message), { appLogs: true });

function Thrower({ error }: { error: Error }): never {
  throw error;
}

async function plainCases(c: Client): Promise<void> {
  setTimeout(() => {
    const error = new Error('clr-timeout');
    try {
      throw error;
    } catch (caught) {
      void c.logException(caught);
      throw caught;
    }
  });
  await pause(300);

  requestAnimationFrame(() => {
    const error = new Error('clr-raf');
    void c.logException(error);
    throw error;
  });
  await pause(300);

  const button = document.createElement('button');
  document.body.appendChild(button);
  button.addEventListener('click', () => {
    const error = new Error('clr-listener');
    try {
      throw error;
    } catch (caught) {
      void c.logException(caught);
      throw caught;
    }
  });
  setTimeout(() => button.click());
  await pause(300);

  setTimeout(() => {
    throw appLogged('clr-app-onerror'); // the app's own `error` listener logs it
  });
  await pause(300);

  // React 18, production build (the e2e bundle defines NODE_ENV=production), no error boundary: React rethrows the render error
  // uncaught, the app's `error` listener logs it, the SDK's detector meets it.
  const host = document.createElement('div');
  document.body.appendChild(host);
  createRoot(host).render(createElement(Thrower, { error: appLogged('clr-react-no-boundary') }));
  await pause(600);

  // Logged and never rethrown: sent as the handled error once its task ends (the hold must not swallow it).
  void c.logException(new Error('clr-handled-only'));
  await pause(300);

  // An AWAITED logException resolves promptly: the hold is one task, not a timer.
  const started = performance.now();
  await c.logException(new Error('clr-awaited'));
  bridge.awaitedMs = performance.now() - started;
  bridge.awaitedUnflushed = !flushed;
}

async function zoneCases(c: Client): Promise<void> {
  const Zone = w.Zone;
  if (Zone === undefined) return;
  bridge.zone = true;
  // Angular's shape: the zone's error hook logs the error and lets it PROPAGATE (returns true): it reaches the window `error` event.
  const propagating = Zone.current.fork({
    name: 'ng-propagate',
    onHandleError: (_d, _c, _t, error) => {
      void c.logException(error);
      return true;
    },
  });
  propagating.run(() =>
    setTimeout(() => {
      throw new Error('clr-zone-propagate');
    }),
  );
  await pause(400);
  // catch, log, rethrow inside a zone task
  Zone.current.run(() =>
    setTimeout(() => {
      const error = new Error('clr-zone-catch-log-rethrow');
      try {
        throw error;
      } catch (caught) {
        void c.logException(caught);
        throw caught;
      }
    }),
  );
  await pause(400);
}

async function vetoCases(c: Client): Promise<void> {
  // `before` drops the LOGGED report of `clr-veto-error` and the DETECTED uncaught report of `clr-veto-uncaught` (by summary: one handler
  // for both). A page-alive uncaught error is an unhandled ERROR (#659), the same type as a logged one, so the veto of either stands for
  // the object: the later report of the same object (the rethrow, the rejection) stays quiet behind it. `clr-veto-control` is not
  // vetoed: the one report that proves the page ran and reported.
  c.setReportHandler({
    before: (request) => {
      const summary = String(request.report.summary ?? '');
      if (summary.includes('clr-veto-error') && request.source.mechanism === 'programmatic')
        return null;
      if (summary.includes('clr-veto-uncaught') && request.source.mechanism === 'uncaught')
        return null;
      return request;
    },
  });
  // The logged error is vetoed; its rethrow reaches window.onerror and stays quiet behind that veto.
  setTimeout(() => {
    const error = new Error('clr-veto-error');
    try {
      throw error;
    } catch (caught) {
      void c.logException(caught);
      throw caught;
    }
  });
  await pause(300);
  // The mirror: the uncaught error is vetoed; a later rejection of the same object stays quiet too.
  const error = new Error('clr-veto-uncaught');
  setTimeout(() => {
    throw error;
  });
  await pause(300);
  void Promise.reject(error);
  await pause(300);
  void c.logException(new Error('clr-veto-control'));
  await pause(300);
}

function evalCases(c: Client): void {
  try {
    // Indirect (a direct eval makes the bundler keep every local name); the frame still names its origin, `eval at <fn> (<url>)`.
    // biome-ignore lint/security/noGlobalEval: the case IS code run through eval (its frames name the origin script)
    const indirect = globalThis.eval;
    indirect('throw new Error("clr-eval")');
  } catch (error) {
    void c.logException(error);
  }
  try {
    new Function('throw new Error("clr-function")')();
  } catch (error) {
    void c.logException(error);
  }
}

async function main(): Promise<void> {
  const endpoint = w.__E2E_COLLECTOR__;
  if (endpoint === undefined || endpoint === '') throw new Error('__E2E_COLLECTOR__ is not set');
  client = await launch('e2e-app-token', {
    endpoint,
    appVersion: '1.0.0',
    appBuild: '1',
    persist: false,
    recover: false,
    limitDetectedReports: false,
    onError: (e: unknown) => bridge.sdkErrors.push(String(e)),
  });
  const c = client;
  w.__E2E_SETTLE__ = async () => {
    flushed = true;
    await pause(300);
    await c.flush(15_000);
  };
  const which = new URLSearchParams(location.search).get('case');
  if (which === 'eval') {
    evalCases(c);
  } else if (which === 'veto') {
    await vetoCases(c);
  } else {
    await plainCases(c);
    await zoneCases(c);
  }
  flushed = true;
  await c.flush(15_000);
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
