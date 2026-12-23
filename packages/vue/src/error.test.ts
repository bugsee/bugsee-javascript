import type { Bugsee } from '@bugsee/browser';
import { BUGSEE_SDK_VERSION } from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installBugseeErrorHandler, reportVueError, type VueAppLike } from './error';

/** Call the installed handler the way VUE does. `instance` is `never` in the structural VueAppLike
 *  (a property holding someone else's callback is checked contravariantly), so the stand-in widens it
 *  at the call site — the one place a real caller is Vue and not us. */
const callHandler = (app: VueAppLike, err: unknown, inst: unknown, info: string): void => {
  (app.config.errorHandler as ((e: unknown, i: unknown, n: string) => void) | undefined)?.(
    err,
    inst,
    info,
  );
};

function fakeClient() {
  const logException = vi.fn(
    (
      _error: unknown,
      _options?: { mechanism?: string; labels?: string[]; unhandled?: boolean },
    ): Promise<{ ok: true }> => Promise.resolve({ ok: true }),
  );
  return { client: { logException } as unknown as Bugsee, logException };
}

// A structural Vue component instance (options-API name / SFC __name) — no vue import.
const instance = (over: Record<string, unknown>) => over;

afterEach(() => {
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

describe('reportVueError', () => {
  it('reports the error with the `vue.error_handler` mechanism and the Vue info as a label', () => {
    const { client, logException } = fakeClient();
    reportVueError(new Error('boom'), { info: 'render function', getClient: () => client });
    expect(logException).toHaveBeenCalledTimes(1);
    const opts = logException.mock.calls[0]?.[1];
    expect(opts?.mechanism).toBe('vue.error_handler');
    expect(opts?.unhandled).toBe(true); // no app recovery path: unhandled by default
    expect(opts?.labels).toContain('vue.info:render function');
  });

  it('`handled: true` files a handled error', () => {
    const { client, logException } = fakeClient();
    reportVueError(new Error('x'), { getClient: () => client, handled: true });
    expect('unhandled' in (logException.mock.calls[0]?.[1] ?? {})).toBe(false);
  });

  describe('installBugseeErrorHandler classification: handled iff the app had its own errorHandler', () => {
    it('no previous handler: UNHANDLED', () => {
      const { client, logException } = fakeClient();
      const app: VueAppLike = { config: {} };
      installBugseeErrorHandler(app, { getClient: () => client });
      vi.spyOn(console, 'error').mockImplementation(() => {});
      callHandler(app, new Error('x'), null, 'setup function');
      expect(logException.mock.calls[0]?.[1]).toMatchObject({
        mechanism: 'vue.error_handler',
        unhandled: true,
      });
    });

    it('Nuxt`s own default handler (flagged __nuxt_default) is not an app recovery path: UNHANDLED, still chained', () => {
      const { client, logException } = fakeClient();
      const nuxtDefault = Object.assign(vi.fn(), { __nuxt_default: true });
      const app: VueAppLike = { config: { errorHandler: nuxtDefault } };
      installBugseeErrorHandler(app, { getClient: () => client });
      callHandler(app, new Error('x'), null, 'setup function');
      expect(nuxtDefault).toHaveBeenCalledTimes(1);
      expect(logException.mock.calls[0]?.[1]?.unhandled).toBe(true);
    });

    it('a handler whose properties cannot be read (throwing get trap) is the app`s: HANDLED, and install does not throw', () => {
      const { client, logException } = fakeClient();
      const hostile = new Proxy(() => {}, {
        get() {
          throw new Error('trap');
        },
      });
      const app: VueAppLike = { config: { errorHandler: hostile as never } };
      const onError = vi.fn();
      expect(() =>
        installBugseeErrorHandler(app, { getClient: () => client, onError }),
      ).not.toThrow();
      callHandler(app, new Error('x'), null, 'setup function');
      expect('unhandled' in (logException.mock.calls[0]?.[1] ?? {})).toBe(false);
    });

    it('an explicit `handled: false` overrides the app-handler rule (what @bugsee/nuxt passes): UNHANDLED, previous handler still chained', () => {
      const { client, logException } = fakeClient();
      const previous = vi.fn(); // unmarked: indistinguishable from an app handler (Nuxt before 4.4.3)
      const app: VueAppLike = { config: { errorHandler: previous } };
      installBugseeErrorHandler(app, { getClient: () => client, handled: false });
      callHandler(app, new Error('x'), null, 'setup function');
      expect(previous).toHaveBeenCalledTimes(1);
      expect(logException.mock.calls[0]?.[1]?.unhandled).toBe(true);
    });

    it('a chained app errorHandler: HANDLED, and still called', () => {
      const { client, logException } = fakeClient();
      const previous = vi.fn();
      const app: VueAppLike = { config: { errorHandler: previous } };
      installBugseeErrorHandler(app, { getClient: () => client });
      callHandler(app, new Error('x'), null, 'setup function');
      expect(previous).toHaveBeenCalledTimes(1);
      expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('vue.error_handler');
      expect('unhandled' in (logException.mock.calls[0]?.[1] ?? {})).toBe(false);
    });
  });

  it('labels the component name from the instance ($options.name)', () => {
    const { client, logException } = fakeClient();
    reportVueError(new Error('x'), {
      instance: instance({ $options: { name: 'UserCard' } }),
      getClient: () => client,
    });
    expect(logException.mock.calls[0]?.[1]?.labels).toContain('vue.component:UserCard');
  });

  it('derives the component name from $.type.name (resolved component) when $options.name is absent', () => {
    const { client, logException } = fakeClient();
    reportVueError(new Error('x'), {
      instance: instance({ $: { type: { name: 'Profile' } } }),
      getClient: () => client,
    });
    expect(logException.mock.calls[0]?.[1]?.labels).toContain('vue.component:Profile');
  });

  it('derives the component name from a functional component $.type.displayName', () => {
    const { client, logException } = fakeClient();
    reportVueError(new Error('x'), {
      instance: instance({ $: { type: { displayName: 'Avatar' } } }),
      getClient: () => client,
    });
    expect(logException.mock.calls[0]?.[1]?.labels).toContain('vue.component:Avatar');
  });

  it('derives the component name from an SFC instance ($.type.__name) when nothing explicit is set', () => {
    const { client, logException } = fakeClient();
    reportVueError(new Error('x'), {
      instance: instance({ $: { type: { __name: 'Dashboard' } } }),
      getClient: () => client,
    });
    expect(logException.mock.calls[0]?.[1]?.labels).toContain('vue.component:Dashboard');
  });

  it('omits labels entirely when there is no component name and no info', () => {
    const { client, logException } = fakeClient();
    reportVueError(new Error('x'), { getClient: () => client });
    expect(logException.mock.calls[0]?.[1]?.labels).toBeUndefined();
  });

  it('tolerates a null instance (Vue passes null with no component context) — no throw, no component label', () => {
    const { client, logException } = fakeClient();
    // The guard must handle null: `null.$options` would throw if dropped. Vue genuinely passes null here.
    expect(() =>
      reportVueError(new Error('x'), { instance: null, info: 'setup', getClient: () => client }),
    ).not.toThrow();
    expect(logException.mock.calls[0]?.[1]?.labels).toEqual(['vue.info:setup']); // only the info label
  });

  it('ignores a nameless object instance (no component label)', () => {
    const { client, logException } = fakeClient();
    reportVueError(new Error('x'), {
      instance: { $options: {} },
      info: 'setup',
      getClient: () => client,
    });
    expect(logException.mock.calls[0]?.[1]?.labels).toEqual(['vue.info:setup']);
  });

  it('adds NO vue.info label for an empty info string', () => {
    // Vue passes `info` on every call; an empty one carries no information, and a bare `vue.info:` label
    // would be an issue-search facet that matches everything and means nothing.
    const { client, logException } = fakeClient();
    reportVueError(new Error('x'), {
      info: '',
      instance: instance({ $options: { name: 'Widget' } }),
      getClient: () => client,
    });
    expect(logException.mock.calls[0]?.[1]?.labels).toEqual(['vue.component:Widget']);
  });

  it('omits labels entirely when the info is empty and there is no component name', () => {
    const { client, logException } = fakeClient();
    reportVueError(new Error('x'), { info: '', getClient: () => client });
    expect(logException.mock.calls[0]?.[1]?.labels).toBeUndefined();
  });

  it('applies a mechanism override', () => {
    const { client, logException } = fakeClient();
    reportVueError(new Error('x'), { getClient: () => client, mechanism: 'programmatic' });
    expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('programmatic');
  });

  it('is a no-op when no client is resolvable', () => {
    expect(() => reportVueError(new Error('x'), { getClient: () => undefined })).not.toThrow();
  });

  it('falls back to the carrier client when no getClient is injected', () => {
    const { client, logException } = fakeClient();
    (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__ = { [BUGSEE_SDK_VERSION]: { client } };
    reportVueError(new Error('via-carrier'));
    expect(logException).toHaveBeenCalledTimes(1);
  });
});

describe('installBugseeErrorHandler', () => {
  it('installs app.config.errorHandler so a Vue error is reported with info + component', () => {
    const { client, logException } = fakeClient();
    const app: VueAppLike = { config: {} };
    installBugseeErrorHandler(app, { getClient: () => client });
    callHandler(
      app,
      new Error('render boom'),
      instance({ $options: { name: 'Widget' } }),
      'render function',
    );
    const opts = logException.mock.calls[0]?.[1];
    expect(opts?.labels).toEqual(['vue.component:Widget', 'vue.info:render function']);
  });

  it('CHAINS a pre-existing errorHandler (the app keeps its own handler)', () => {
    const { client } = fakeClient();
    const previous = vi.fn();
    const app: VueAppLike = { config: { errorHandler: previous } };
    installBugseeErrorHandler(app, { getClient: () => client });
    const err = new Error('x');
    const inst = instance({});
    callHandler(app, err, inst, 'mounted hook');
    expect(previous).toHaveBeenCalledWith(err, inst, 'mounted hook'); // the app's handler still runs
  });
});
