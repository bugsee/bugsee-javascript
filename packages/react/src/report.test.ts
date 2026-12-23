import type { Bugsee } from '@bugsee/browser';
import {
  BUGSEE_SDK_VERSION,
  buildCrashJson,
  displayOnlyContextOf,
  parseV8Stack,
  setCarrierClient,
  setCarrierPendingLaunch,
} from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { linkComponentStack, reportReactError, reportRouteError } from './report';

// A fake client capturing logException calls (the only method the adapter touches).
function fakeClient() {
  const logException = vi.fn(
    (
      _error: unknown,
      _options?: { mechanism?: string; unhandled?: boolean },
    ): Promise<{ ok: true }> => Promise.resolve({ ok: true }),
  );
  const client = { logException } as unknown as Bugsee;
  return { client, logException };
}

const COMPONENT_STACK = '\n    in Widget (at App.tsx:10)\n    in App';

/** The chain a report shows for `error`: each link's reason and whether it is display-only. */
const shownChain = (error: unknown): Array<[string | undefined, boolean | undefined]> => {
  const links: Array<[string | undefined, boolean | undefined]> = [];
  for (
    let link: ReturnType<typeof buildCrashJson>['exception'] | undefined = buildCrashJson(error, {
      parseStack: parseV8Stack,
    }).exception;
    link !== undefined;
    link = link.cause
  ) {
    links.push([link.reason, link.display_only]);
  }
  return links;
};
const STACK_LINK = `React component stack:${COMPONENT_STACK}`;
/** The display-only context a `logException` call was given for its report. */
const displayContextOf = (options: unknown): Error | undefined =>
  (options as { displayContext?: Error } | undefined)?.displayContext;

/** An Error with `causes` Error causes below it (each its own object). */
const withCauses = (causes: number): Error => {
  const top = new Error('top');
  let link = top;
  for (let i = 1; i <= causes; i++) {
    const next = new Error(`c${i}`);
    link.cause = next;
    link = next;
  }
  return top;
};

afterEach(() => {
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

describe('reportReactError', () => {
  it('reports the error to the injected client with the default `uncaught` mechanism', () => {
    const { client, logException } = fakeClient();
    reportReactError(new Error('render failed'), { getClient: () => client });
    expect(logException).toHaveBeenCalledTimes(1);
    expect((logException.mock.calls[0]?.[0] as Error).message).toBe('render failed');
    expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('uncaught');
  });

  it('applies a mechanism override', () => {
    const { client, logException } = fakeClient();
    reportReactError(new Error('x'), { getClient: () => client, mechanism: 'programmatic' });
    expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('programmatic');
  });

  // React 18 production writes the component stack in V8 format, with the deployed script URLs (hash, query) in it.
  const V8_COMPONENT_STACK = (deploy: string) =>
    `\n    at Widget (https://shop.test/assets/index-${deploy}.js?v=${deploy}:1:2)\n    at App (https://shop.test/assets/index-${deploy}.js?v=${deploy}:3:4)`;
  const reported = (componentStack: string) => {
    const { client, logException } = fakeClient();
    const err = new Error('boom');
    err.stack = 'Error: boom\n    at render (/app/App.js:3:4)';
    reportReactError(err, { getClient: () => client, componentStack });
    return {
      error: logException.mock.calls[0]?.[0] as Error,
      options: logException.mock.calls[0]?.[1] as { extraDescription?: string },
    };
  };

  it('links the component stack as a display-only link at the end of the chain (not in the description too), never into the error', () => {
    const { error, options } = reported(COMPONENT_STACK);
    expect(Object.hasOwn(error, 'cause')).toBe(false); // nothing written into the application's error
    expect(options.extraDescription).toBeUndefined();
    expect(shownChain(error)).toEqual([
      ['boom', undefined],
      [STACK_LINK, true],
    ]);
  });

  it('passes the report its own context (the one attached to the error), so the client shows it for THIS report', () => {
    const { client, logException } = fakeClient();
    const err = new Error('boom');
    reportReactError(err, { getClient: () => client, componentStack: COMPONENT_STACK });
    const given = displayContextOf(logException.mock.calls[0]?.[1]);
    expect(given?.stack).toBe(STACK_LINK);
    expect(displayOnlyContextOf(err)).toBe(given); // also beside the error: a window `error` replayed at launch files it
    reportReactError(new Error('plain'), { getClient: () => client });
    expect('displayContext' in (logException.mock.calls[1]?.[1] ?? {})).toBe(false);
  });

  it('a value that cannot take the link (a string) gets no context: the stack goes in the description', () => {
    const { client, logException } = fakeClient();
    reportReactError('thrown string', { getClient: () => client, componentStack: COMPONENT_STACK });
    expect('displayContext' in (logException.mock.calls[0]?.[1] ?? {})).toBe(false);
    expect(
      (logException.mock.calls[0]?.[1] as { extraDescription?: string } | undefined)
        ?.extraDescription,
    ).toBe(STACK_LINK);
  });

  it("two errors sharing one cause, reported from two components: the second chain never shows the first's stack", () => {
    const offline = new Error('offline'); // a module-level error the application reuses
    const first = new Error('first', { cause: offline });
    const second = new Error('second', { cause: offline });
    const { client } = fakeClient();
    reportReactError(first, { getClient: () => client, componentStack: '\n    in CartA' });
    reportReactError(second, { getClient: () => client, componentStack: '\n    in CartB' });
    expect(shownChain(second)).toEqual([
      ['second', undefined],
      ['offline', undefined],
      ['React component stack:\n    in CartB', true],
    ]);
    expect(shownChain(first).at(-1)).toEqual(['React component stack:\n    in CartA', true]);
    expect(Object.hasOwn(offline, 'cause')).toBe(false);
    expect(shownChain(offline)).toEqual([['offline', undefined]]);
  });

  it('a React 18 (V8-format) component stack is not a grouping input: two deploys sign the same', () => {
    // As a SIGNED `cause` link its reason (with the script URLs) and frames were signed: every redeploy was a new issue.
    const signedOf = (error: Error) => {
      const crash = buildCrashJson(error, { parseStack: parseV8Stack });
      const { cause: link, ...own } = crash.exception;
      expect(link?.display_only).toBe(true);
      return own;
    };
    expect(signedOf(reported(V8_COMPONENT_STACK('3f2a')).error)).toEqual(
      signedOf(reported(V8_COMPONENT_STACK('9b1c')).error),
    );
  });

  it('a chain with no room left (11 errors: the link would never be shown) gets the component stack in the description instead', () => {
    const { client, logException } = fakeClient();
    reportReactError(withCauses(10), { getClient: () => client, componentStack: COMPONENT_STACK });
    expect(logException.mock.calls[0]?.[1]).toMatchObject({ extraDescription: STACK_LINK });
    const fits = fakeClient();
    reportReactError(withCauses(9), {
      getClient: () => fits.client,
      componentStack: COMPONENT_STACK,
    });
    expect(fits.logException.mock.calls[0]?.[1]).not.toHaveProperty('extraDescription');
  });

  it('a frozen error takes the link too (nothing is written into it): no description needed', () => {
    const { client, logException } = fakeClient();
    const err = Object.freeze(new Error('frozen'));
    reportReactError(err, { getClient: () => client, componentStack: COMPONENT_STACK });
    expect(logException.mock.calls[0]?.[1]).not.toHaveProperty('extraDescription');
    expect(shownChain(err).at(-1)).toEqual([STACK_LINK, true]);
  });

  describe('linkComponentStack (the public, manual link): context at the END of the chain, display-only', () => {
    const crashOf = (deploy: string, cause?: unknown) => {
      const err = new Error('boom');
      err.stack = 'Error: boom\n    at render (/app/App.js:3:4)';
      if (cause !== undefined) err.cause = cause;
      linkComponentStack(err, V8_COMPONENT_STACK(deploy));
      return buildCrashJson(err, { parseStack: parseV8Stack });
    };
    /** The signed chain: every link up to (not including) the first display_only one. */
    const signed = (crash: ReturnType<typeof crashOf>) => {
      const links: unknown[] = [];
      for (
        let e: typeof crash.exception | undefined = crash.exception;
        e !== undefined && e.display_only !== true;
        e = e.cause
      ) {
        links.push({ name: e.name, reason: e.reason, frames: e.frames });
      }
      return links;
    };

    it('shows the component stack as a display_only link; two deploys sign the same', () => {
      const crash = crashOf('3f2a');
      expect(crash.exception.cause?.display_only).toBe(true);
      expect(crash.exception.cause?.reason).toContain('React component stack');
      expect(signed(crash)).toEqual(signed(crashOf('9b1c')));
      expect(signed(crash)).toHaveLength(1);
    });

    it('an existing cause stays signed: the component stack is appended BEHIND it, never in front', () => {
      const cause = () => {
        const c = new Error('db down');
        c.stack = 'Error: db down\n    at query (/app/db.js:9:9)';
        return c;
      };
      const crash = crashOf('3f2a', cause());
      expect(crash.exception.cause?.reason).toBe('db down');
      expect(crash.exception.cause?.display_only).toBeUndefined();
      expect(crash.exception.cause?.cause?.display_only).toBe(true);
      expect(signed(crash)).toEqual(signed(crashOf('9b1c', cause())));
      expect(signed(crash)).toHaveLength(2);
    });

    it('a chain that ends in a value that is not an Error: the link follows it, and the value is never written to', () => {
      const err = new Error('boom');
      err.cause = 'timeout';
      expect(linkComponentStack(err, COMPONENT_STACK)).toBe(true);
      expect(err.cause).toBe('timeout');
      expect(shownChain(err)).toEqual([
        ['boom', undefined],
        ['timeout', true],
        [STACK_LINK, true],
      ]);
      const record = { code: 'E_DB' }; // the application's own object: never written to
      const other = new Error('boom');
      other.cause = record;
      expect(linkComponentStack(other, COMPONENT_STACK)).toBe(true);
      expect(record).toEqual({ code: 'E_DB' });
    });

    it('a cyclic chain is walked once, left as it is, and the link follows its last shown link', () => {
      const a = new Error('a');
      const b = new Error('b');
      a.cause = b;
      b.cause = a;
      expect(linkComponentStack(a, COMPONENT_STACK)).toBe(true);
      expect(a.cause).toBe(b);
      expect(b.cause).toBe(a);
      expect(shownChain(a)).toEqual([
        ['a', undefined],
        ['b', undefined],
        [STACK_LINK, true],
      ]);
    });

    it('the depth core shows, exactly: 10 errors take the link as the 11th exception; 11 errors do not', () => {
      const ten = withCauses(9);
      expect(linkComponentStack(ten, COMPONENT_STACK)).toBe(true);
      const shown = shownChain(ten); // a context applies to one report: built once
      expect(shown).toHaveLength(11);
      expect(shown.at(-1)).toEqual([STACK_LINK, true]);
      const eleven = withCauses(10);
      expect(linkComponentStack(eleven, COMPONENT_STACK)).toBe(false);
      expect(shownChain(eleven)).toHaveLength(11);
      expect(shownChain(eleven).at(-1)).toEqual(['c10', undefined]);
      const thirteen = withCauses(12);
      expect(linkComponentStack(thirteen, COMPONENT_STACK)).toBe(false);
    });
  });

  it('is a no-op when no client is resolvable (SDK not launched)', () => {
    expect(() => reportReactError(new Error('x'), { getClient: () => undefined })).not.toThrow();
  });

  it('links nothing when there is no client to report to', () => {
    const err = new Error('x');
    // The component-stack link is made only when we actually report (resolveClient runs BEFORE linkComponentStack).
    reportReactError(err, { getClient: () => undefined, componentStack: COMPONENT_STACK });
    expect(err.cause).toBeUndefined();
    expect(shownChain(err)).toEqual([['x', undefined]]);
  });

  it('falls back to the carrier client when no getClient is injected', () => {
    const { client, logException } = fakeClient();
    (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__ = { [BUGSEE_SDK_VERSION]: { client } }; // seed the carrier slot
    reportReactError(new Error('via-carrier'));
    expect(logException).toHaveBeenCalledTimes(1);
    expect((logException.mock.calls[0]?.[0] as Error).message).toBe('via-carrier');
  });

  it('is a no-op (no throw) when no SDK is launched and no getClient is injected', () => {
    expect(() => reportReactError(new Error('x'))).not.toThrow(); // carrier empty → defaultGetClient undefined
  });

  it('REPORTS a frozen / sealed / non-extensible error, with its link (nothing is written into it)', () => {
    // A frozen error once produced NO report at all: writing `error.cause` threw before `reportError` ran.
    for (const harden of [Object.freeze, Object.seal, Object.preventExtensions]) {
      const { client, logException } = fakeClient();
      const err = harden(new Error(`hardened by ${harden.name}`));
      reportReactError(err, { getClient: () => client, componentStack: COMPONENT_STACK });
      expect(logException).toHaveBeenCalledTimes(1);
      expect(logException.mock.calls[0]?.[0]).toBe(err); // the SAME object
      expect(shownChain(err).at(-1)).toEqual([STACK_LINK, true]);
    }
  });

  it('still reports when reading the existing `cause` throws', () => {
    // The frame chains any EXISTING cause behind it, so the link also READS `error.cause` — a getter the
    // app owns, on an object the app owns.
    const { client, logException } = fakeClient();
    const err = new Error('boom');
    Object.defineProperty(err, 'cause', {
      get() {
        throw new Error('hostile cause getter');
      },
      configurable: true,
    });
    expect(() =>
      reportReactError(err, { getClient: () => client, componentStack: COMPONENT_STACK }),
    ).not.toThrow();
    expect(logException).toHaveBeenCalledTimes(1);
  });
});

describe('linkComponentStack', () => {
  it('attaches the component stack as context the report shows (its text as the stack), writing nothing into the error', () => {
    const err = new Error('boom');
    expect(linkComponentStack(err, COMPONENT_STACK)).toBe(true);
    expect(Object.hasOwn(err, 'cause')).toBe(false);
    expect(displayOnlyContextOf(err)?.stack).toBe(STACK_LINK); // its text IS the stack (shown once in the description)
    const crash = buildCrashJson(err, { parseStack: parseV8Stack });
    expect(crash.exception.cause?.reason).toBe(STACK_LINK);
    expect(crash.exception.cause?.display_only).toBe(true);
    expect(displayOnlyContextOf(err)).toBeUndefined(); // that report took it
    // the component stack only: none of the SDK frames that made the link
    expect(JSON.stringify(crash.exception.cause?.frames)).toContain('in Widget');
    expect(JSON.stringify(crash.exception.cause?.frames)).not.toMatch(
      /linkComponentStack|report\.ts/,
    );
  });

  it('keeps an existing cause as it is: the link is shown behind it, at the end of the chain', () => {
    const root = new Error('root cause');
    const err = new Error('boom');
    err.cause = root;
    expect(linkComponentStack(err, COMPONENT_STACK)).toBe(true);
    expect(err.cause).toBe(root); // still the direct cause (it stays signed)
    expect(Object.hasOwn(root, 'cause')).toBe(false);
    expect(shownChain(err)).toEqual([
      ['boom', undefined],
      ['root cause', undefined],
      [STACK_LINK, true],
    ]);
  });

  it('is a no-op for a non-Error value', () => {
    const value = { not: 'an error' };
    expect(linkComponentStack(value, COMPONENT_STACK)).toBe(false);
    expect(value).toEqual({ not: 'an error' }); // unchanged
  });

  it('is a no-op for an empty or undefined component stack', () => {
    const a = new Error('a');
    expect(linkComponentStack(a, undefined)).toBe(false);
    expect(shownChain(a)).toEqual([['a', undefined]]);
    const b = new Error('b');
    expect(linkComponentStack(b, '')).toBe(false);
    expect(shownChain(b)).toEqual([['b', undefined]]);
  });
});

describe('reportRouteError', () => {
  it('reports a route error the router surfaced, and dedupes a re-render of the same one', () => {
    // A react-router data router catches a route element's render throw in its OWN boundary, before
    // any ancestor sees it — so a BugseeErrorBoundary around <RouterProvider> never fires and nothing
    // is reported. The app picks the error up from `useRouteError()` and hands it here instead.
    const { client, logException } = fakeClient();
    const error = new Error('route boom');
    reportRouteError(error, { getClient: () => client });
    reportRouteError(error, { getClient: () => client }); // a re-render of the same error element
    expect(logException).toHaveBeenCalledTimes(2); // both forwarded; the CORE dedupes by instance
    expect(logException.mock.calls[0]?.[0]).toBe(error);
    expect(logException.mock.calls[0]?.[1]).toMatchObject({ mechanism: 'react.route_error' });
  });

  it('a route error element renders a recovery UI: HANDLED (no uncaught flag), overridable with `handled: false`', () => {
    const { client, logException } = fakeClient();
    reportRouteError(new Error('a'), { getClient: () => client });
    reportRouteError(new Error('b'), { getClient: () => client, handled: false });
    expect('unhandled' in (logException.mock.calls[0]?.[1] ?? {})).toBe(false);
    expect(logException.mock.calls[1]?.[1]?.unhandled).toBe(true);
  });

  it('lets the caller override the mechanism', () => {
    const { client, logException } = fakeClient();
    reportRouteError(new Error('x'), { getClient: () => client, mechanism: 'programmatic' });
    expect(logException.mock.calls[0]?.[1]).toMatchObject({ mechanism: 'programmatic' });
  });

  it('links a component stack when the caller has one', () => {
    const { client, logException } = fakeClient();
    const error = new Error('x');
    reportRouteError(error, { getClient: () => client, componentStack: '\n    at Route' });
    expect(shownChain(logException.mock.calls[0]?.[0]).at(-1)).toEqual([
      'React component stack:\n    at Route',
      true,
    ]);
  });

  it('never throws out of the app when there is no launched client', () => {
    expect(() => reportRouteError(new Error('x'), { getClient: () => undefined })).not.toThrow();
  });
});

describe('reportReactError before the launch settles (issue #253)', () => {
  afterEach(() => {
    setCarrierPendingLaunch(undefined);
  });

  it('holds a first-render error and links its component stack once the client exists', async () => {
    const { client, logException } = fakeClient();
    let finish!: () => void;
    setCarrierPendingLaunch(
      new Promise<void>((resolve) => {
        finish = () => {
          setCarrierClient(client);
          resolve();
        };
      }),
    );
    const err = new Error('first render');
    reportReactError(err, { componentStack: COMPONENT_STACK });
    expect(logException).not.toHaveBeenCalled();
    // Linked NOW, not at delivery: a window `error` event for the same instance may be replayed at launch start
    // and win the core's instance dedup, so the stack must already go with the error it files.
    expect(displayOnlyContextOf(err)?.stack).toBe(STACK_LINK);
    finish();
    // By CONDITION, never a fixed sleep (issue #451: a 10 ms sleep missed the delivery timer on a loaded CI runner, and the late
    // delivery then leaked into the next test's client).
    await vi.waitFor(() => expect(logException).toHaveBeenCalledTimes(1));
    setCarrierPendingLaunch(undefined);
    expect(logException).toHaveBeenCalledTimes(1);
    expect(logException.mock.calls[0]?.[0]).toBe(err);
    // and the held report carries its own context, whatever the instance holds by then
    expect(displayContextOf(logException.mock.calls[0]?.[1])?.stack).toBe(STACK_LINK);
  });

  it('the same instance reported from two components while held: each delivered report carries ITS component stack', async () => {
    const { client, logException } = fakeClient();
    let finish!: () => void;
    setCarrierPendingLaunch(
      new Promise<void>((resolve) => {
        finish = () => {
          setCarrierClient(client);
          resolve();
        };
      }),
    );
    const reused = new Error('offline');
    reportReactError(reused, { componentStack: '\n    in ComponentA' });
    reportReactError(reused, { componentStack: '\n    in ComponentB' });
    finish();
    // Delivered when the pending launch settles: waited for by CONDITION, never a fixed sleep (round 15: 10 ms failed 1 of 9 loaded runs).
    await vi.waitFor(() => expect(logException).toHaveBeenCalledTimes(2));
    setCarrierPendingLaunch(undefined);
    expect(logException.mock.calls.map(([, options]) => displayContextOf(options)?.stack)).toEqual([
      'React component stack:\n    in ComponentA',
      'React component stack:\n    in ComponentB',
    ]);
  });

  it('a held string report keeps the application call site (captured at call time, not at delivery)', async () => {
    const { client, logException } = fakeClient();
    let finish!: () => void;
    setCarrierPendingLaunch(
      new Promise<void>((resolve) => {
        finish = () => {
          setCarrierClient(client);
          resolve();
        };
      }),
    );
    function renderThatThrowsAString(): void {
      reportReactError('held string');
    }
    renderThatThrowsAString();
    finish();
    await vi.waitFor(() => expect(logException).toHaveBeenCalledTimes(1));
    const stack = (logException.mock.calls[0]?.[1] as { callSiteStack?: string } | undefined)
      ?.callSiteStack;
    expect(stack).toContain('renderThatThrowsAString');
  });

  it('links nothing when there is neither a client nor a launch in flight', () => {
    const err = new Error('no sdk');
    reportReactError(err, { componentStack: COMPONENT_STACK });
    expect(err.cause).toBeUndefined();
    expect(shownChain(err)).toEqual([['no sdk', undefined]]);
  });

  // The stack is linked at CALL time, for a report that is held. A held report that never runs must not leave it on the instance:
  // the application reuses error instances, and a later, unrelated report through the same one would show this component's stack.
  describe('a held report that never runs takes its component stack with it (a reused error)', () => {
    const launching = () => {
      let finish!: (client?: Bugsee) => void;
      setCarrierPendingLaunch(
        new Promise<void>((resolve) => {
          finish = (client) => {
            if (client !== undefined) setCarrierClient(client);
            resolve();
          };
        }),
      );
      return (client?: Bugsee) => finish(client);
    };
    // Drains the held deliveries by ORDER, not by wall time (issue #451): each is a setTimeout(0) queued in the microtasks after the launch
    // settles, so a timer queued after those microtasks have run fires after every one of them.
    const settle = async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    };

    it('dropped because the backlog is full (50 held): nothing stays attached, and the next report of the instance shows none', async () => {
      const { client, logException } = fakeClient();
      const finish = launching();
      for (let i = 0; i < 50; i++) reportReactError(new Error(`filler ${i}`)); // the shared backlog, full
      const reused = new Error('offline');
      reportReactError(reused, { componentStack: '\n    in Dropped' });
      expect(displayOnlyContextOf(reused)).toBeUndefined();
      expect(shownChain(reused)).toEqual([['offline', undefined]]);
      finish(client);
      await settle();
      await vi.waitFor(() => expect(logException).toHaveBeenCalledTimes(50)); // every filler delivered: the backlog is empty again
      setCarrierPendingLaunch(undefined);
      expect(logException.mock.calls.map(([e]) => e)).not.toContain(reused);
      reportReactError(reused, { getClient: () => client });
      expect(displayContextOf(logException.mock.calls.at(-1)?.[1])).toBeUndefined();
      expect(shownChain(reused)).toEqual([['offline', undefined]]);
      setCarrierClient(undefined);
    });

    it('dropped because the launch settled without a client: nothing stays attached', async () => {
      const finish = launching();
      const reused = new Error('offline');
      reportReactError(reused, { componentStack: '\n    in Dropped' });
      expect(displayOnlyContextOf(reused)?.stack).toBe('React component stack:\n    in Dropped');
      finish(); // disabled / failed launch
      await settle();
      await vi.waitFor(() => expect(displayOnlyContextOf(reused)).toBeUndefined()); // the drop ran
      expect(displayOnlyContextOf(reused)).toBeUndefined();
      expect(shownChain(reused)).toEqual([['offline', undefined]]);
    });

    // Relies on settle() (Node same-delay timer FIFO order, real timers): it would not hold under jsdom or fake timers.
    it('only its OWN link is removed: one another caller attached meanwhile stays', async () => {
      const finish = launching();
      const reused = new Error('offline');
      reportReactError(reused, { componentStack: '\n    in Dropped' });
      linkComponentStack(reused, '\n    in Other'); // e.g. an ErrorBoundary of another tree, linking for its own report
      finish();
      await settle();
      expect(displayOnlyContextOf(reused)?.stack).toBe('React component stack:\n    in Other');
    });
  });
});
