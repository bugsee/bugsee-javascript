import {
  createClient,
  type ReportingRequest,
  setCarrierClient,
  setCarrierPendingLaunch,
} from '@bugsee/core';
import {
  BugseeErrorBoundary as RealBugseeErrorBoundary,
  BugseeProfiler as RealBugseeProfiler,
  withBugseeErrorBoundary as realWithBugseeErrorBoundary,
} from '@bugsee/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Mock the browser umbrella launch so the client-init composition is tested without a real browser
// environment (the real launch is covered in @bugsee/browser). vi.mock intercepts `import { launch }`.
const { launch } = vi.hoisted(() => ({ launch: vi.fn() }));
vi.mock('@bugsee/bugsee', () => ({ launch }));

import * as clientEntry from './client';
import {
  createOnRouterTransitionStart,
  MAX_HELD_TRANSITIONS,
  onRouterTransitionStart,
  registerClient,
  reportNextError,
} from './client';

function fakeClient() {
  return { addBreadcrumb: vi.fn<(b: unknown) => void>() };
}

describe('client entry surface', () => {
  it('re-exports the REAL @bugsee/react boundaries (one-import DX for Next apps)', () => {
    // Referential identity — proves the actual @bugsee/react symbols, not just same-shaped functions.
    expect(clientEntry.BugseeErrorBoundary).toBe(RealBugseeErrorBoundary);
    expect(clientEntry.withBugseeErrorBoundary).toBe(realWithBugseeErrorBoundary);
    expect(clientEntry.BugseeProfiler).toBe(RealBugseeProfiler);
  });
});

describe('registerClient', () => {
  afterEach(() => launch.mockReset());

  it('launches the batteries-included browser SDK with the appToken + options', async () => {
    const sentinel = { id: 'browser-client' };
    launch.mockReturnValue(sentinel);
    const result = await registerClient('tok', { captureLogs: false });
    expect(launch).toHaveBeenCalledWith('tok', { captureLogs: false });
    expect(result).toBe(sentinel);
  });

  it('defaults the options to an empty object', async () => {
    launch.mockReturnValue({});
    await registerClient('tok');
    expect(launch).toHaveBeenCalledWith('tok', {});
  });
});

describe('createOnRouterTransitionStart', () => {
  it('records a navigation breadcrumb on a soft navigation', () => {
    const client = fakeClient();
    const handler = createOnRouterTransitionStart({ getClient: () => client as never });
    handler('/dashboard', 'push');
    expect(client.addBreadcrumb).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'navigation',
        category: 'navigation',
        message: '/dashboard',
        data: expect.objectContaining({ href: '/dashboard', navigationType: 'push' }),
      }),
    );
  });

  it('writes the SANITIZED href, never the raw one (message and data)', () => {
    const client = fakeClient();
    const handler = createOnRouterTransitionStart({ getClient: () => client as never });
    handler('/cb?code=AUTH&token=SECRET&tab=1#access_token=SECRET2', 'push');
    const crumb = client.addBreadcrumb.mock.calls[0]?.[0] as {
      message: string;
      data: { href: string; navigationType: string };
    };
    const clean = '/cb?code=%3Credacted%3E&token=%3Credacted%3E&tab=1#access_token=%3Credacted%3E';
    expect(crumb.message).toBe(clean);
    expect(crumb.data).toEqual({ href: clean, navigationType: 'push' });
    expect(JSON.stringify(crumb)).not.toMatch(/SECRET|AUTH/);
  });

  it('sanitizes an absolute href too (userinfo, nested URL)', () => {
    const client = fakeClient();
    const handler = createOnRouterTransitionStart({ getClient: () => client as never });
    handler('https://u:pw@a.com/x?next=https://b.com/?token=SECRET', 'replace');
    expect(JSON.stringify(client.addBreadcrumb.mock.calls[0]?.[0])).not.toMatch(/pw@|SECRET/);
  });

  it('redacts `key` and `code` (query, fragment, matrix, encoded name, nested URL) in the breadcrumb', () => {
    const client = fakeClient();
    const handler = createOnRouterTransitionStart({ getClient: () => client as never });
    handler('/p;key=S1?%6Bey=S2&next=https%3A%2F%2Fb.com%2Fcb%3Fcode%3DS3&ok=1#code=S4', 'push');
    const crumb = JSON.stringify(client.addBreadcrumb.mock.calls[0]?.[0]);
    expect(crumb).not.toMatch(/S[1-4]/);
    expect(crumb).toContain('ok=1');
  });

  it('is a no-op when no client is active (consults the resolver, does not throw)', () => {
    const getClient = vi.fn<() => undefined>(() => undefined);
    const handler = createOnRouterTransitionStart({ getClient });
    expect(() => handler('/x', 'replace')).not.toThrow();
    expect(getClient).toHaveBeenCalledTimes(1);
  });

  it('never throws out of the router when the client throws', () => {
    const client = {
      addBreadcrumb: vi.fn(() => {
        throw new Error('capture failed');
      }),
    };
    const handler = createOnRouterTransitionStart({ getClient: () => client as never });
    expect(() => handler('/x', 'traverse')).not.toThrow();
  });

  it('defaults to the carrier client when no getClient is provided (no launch → safe no-op)', () => {
    expect(() => onRouterTransitionStart('/x', 'push')).not.toThrow();
  });

  describe('before the client exists (issue #304)', () => {
    afterEach(() => {
      setCarrierClient(undefined);
      setCarrierPendingLaunch(undefined);
      vi.useRealTimers();
    });

    it('holds transitions while the launch is pending and records them in order, with their ORIGINAL timestamps', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(1000);
      let resolveLaunch: () => void = () => undefined;
      setCarrierPendingLaunch(new Promise<void>((r) => (resolveLaunch = r)));
      const client = fakeClient();
      let launched = false;
      const handler = createOnRouterTransitionStart({
        getClient: () => (launched ? (client as never) : undefined),
      });
      handler('/a', 'push');
      vi.setSystemTime(2000);
      handler('/b?code=secret', 'replace');
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(client.addBreadcrumb).not.toHaveBeenCalled();
      launched = true;
      vi.setSystemTime(5000);
      resolveLaunch();
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(client.addBreadcrumb).toHaveBeenCalledTimes(2);
      const [first, second] = client.addBreadcrumb.mock.calls.map(
        (c) => c[0] as Record<string, unknown>,
      );
      expect(first).toMatchObject({
        message: '/a',
        timestamp: 1000,
        data: { navigationType: 'push' },
      });
      expect(second).toMatchObject({ timestamp: 2000, data: { navigationType: 'replace' } });
      expect(JSON.stringify(second)).not.toContain('secret');
      expect((second as { message: string }).message).toMatch(/^\/b/);
    });

    it('does not record when the pending launch fails', async () => {
      setCarrierPendingLaunch(Promise.reject(new Error('launch failed')));
      const getClient = vi.fn<() => undefined>(() => undefined);
      expect(() => createOnRouterTransitionStart({ getClient })('/x', 'push')).not.toThrow();
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(getClient).toHaveBeenCalledTimes(1); // never re-consulted after the failure
    });

    it('with no client and no pending launch, nothing is held', async () => {
      const getClient = vi.fn<() => undefined>(() => undefined);
      createOnRouterTransitionStart({ getClient })('/x', 'push');
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(getClient).toHaveBeenCalledTimes(1);
    });

    it('lets the client stamp its own clock when it already exists (no timestamp passed)', () => {
      const client = fakeClient();
      createOnRouterTransitionStart({ getClient: () => client as never })('/x', 'push');
      expect(client.addBreadcrumb.mock.calls[0]?.[0]).not.toHaveProperty('timestamp');
    });

    it('never throws out of the held path when the late resolve or record throws', async () => {
      let resolveLaunch: () => void = () => undefined;
      setCarrierPendingLaunch(new Promise<void>((r) => (resolveLaunch = r)));
      const getClient = vi
        .fn<() => never>()
        .mockReturnValueOnce(undefined as never)
        .mockImplementation(() => {
          throw new Error('late');
        });
      createOnRouterTransitionStart({ getClient })('/x', 'push');
      resolveLaunch();
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(getClient).toHaveBeenCalledTimes(2);
    });

    it('never throws out of the held path when recording itself throws', async () => {
      setCarrierPendingLaunch(Promise.resolve());
      const addBreadcrumb = vi.fn(() => {
        throw new Error('record failed');
      });
      let launched = false;
      createOnRouterTransitionStart({
        getClient: () => (launched ? ({ addBreadcrumb } as never) : undefined),
      })('/x', 'push');
      launched = true;
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(addBreadcrumb).toHaveBeenCalledTimes(1);
    });

    it('admits at most MAX_HELD_TRANSITIONS while the launch is pending; later ones are dropped, earlier kept', async () => {
      let resolveLaunch: () => void = () => undefined;
      setCarrierPendingLaunch(new Promise<void>((r) => (resolveLaunch = r)));
      const client = fakeClient();
      let launched = false;
      const handler = createOnRouterTransitionStart({
        getClient: () => (launched ? (client as never) : undefined),
      });
      for (let i = 0; i < MAX_HELD_TRANSITIONS + 5; i++) handler(`/p${i}`, 'push');
      launched = true;
      resolveLaunch();
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(client.addBreadcrumb).toHaveBeenCalledTimes(MAX_HELD_TRANSITIONS);
      expect(client.addBreadcrumb.mock.calls[0]?.[0]).toMatchObject({ message: '/p0' });
    });

    it('the cap frees when the launch settles, so a LATER pending window (relaunch) holds again', async () => {
      let resolveFirst: () => void = () => undefined;
      setCarrierPendingLaunch(new Promise<void>((r) => (resolveFirst = r)));
      const client = fakeClient();
      let launched = false;
      const handler = createOnRouterTransitionStart({
        getClient: () => (launched ? (client as never) : undefined),
      });
      for (let i = 0; i < MAX_HELD_TRANSITIONS; i++) handler(`/a${i}`, 'push');
      launched = true;
      resolveFirst();
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(client.addBreadcrumb).toHaveBeenCalledTimes(MAX_HELD_TRANSITIONS);
      launched = false;
      let resolveSecond: () => void = () => undefined;
      setCarrierPendingLaunch(new Promise<void>((r) => (resolveSecond = r)));
      handler('/second-window', 'push');
      launched = true;
      resolveSecond();
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(client.addBreadcrumb).toHaveBeenCalledTimes(MAX_HELD_TRANSITIONS + 1);
    });

    it('a live transition records even with the cap full', async () => {
      setCarrierPendingLaunch(new Promise<void>(() => undefined));
      const client = fakeClient();
      let launched = false;
      const handler = createOnRouterTransitionStart({
        getClient: () => (launched ? (client as never) : undefined),
      });
      for (let i = 0; i < MAX_HELD_TRANSITIONS; i++) handler(`/a${i}`, 'push');
      launched = true;
      handler('/live', 'push');
      expect(client.addBreadcrumb).toHaveBeenCalledTimes(1);
    });

    it('transitions with no client and no pending launch consume no held budget', async () => {
      const client = fakeClient();
      let launched = false;
      const handler = createOnRouterTransitionStart({
        getClient: () => (launched ? (client as never) : undefined),
      });
      for (let i = 0; i < MAX_HELD_TRANSITIONS + 1; i++) handler(`/none${i}`, 'push');
      let resolve: () => void = () => undefined;
      setCarrierPendingLaunch(new Promise<void>((r) => (resolve = r)));
      handler('/held', 'push');
      launched = true;
      resolve();
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(client.addBreadcrumb).toHaveBeenCalledTimes(1);
    });

    it('a rejected pending launch also frees the held budget', async () => {
      let rejectFirst: (e: Error) => void = () => undefined;
      setCarrierPendingLaunch(new Promise<void>((_, rej) => (rejectFirst = rej)));
      const client = fakeClient();
      let launched = false;
      const handler = createOnRouterTransitionStart({
        getClient: () => (launched ? (client as never) : undefined),
      });
      for (let i = 0; i < MAX_HELD_TRANSITIONS; i++) handler(`/a${i}`, 'push');
      rejectFirst(new Error('failed'));
      for (let i = 0; i < 10; i++) await Promise.resolve();
      let resolve: () => void = () => undefined;
      setCarrierPendingLaunch(new Promise<void>((r) => (resolve = r)));
      handler('/after', 'push');
      launched = true;
      resolve();
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(client.addBreadcrumb).toHaveBeenCalledTimes(1);
    });

    it('drops the held transition when the client is still absent after the launch settles', async () => {
      setCarrierPendingLaunch(Promise.resolve());
      const getClient = vi.fn<() => undefined>(() => undefined);
      createOnRouterTransitionStart({ getClient })('/x', 'push');
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(getClient).toHaveBeenCalledTimes(2);
    });
  });

  describe('default carrier binding', () => {
    afterEach(() => setCarrierClient(undefined));

    it('records the navigation breadcrumb against the carrier client (default resolver)', () => {
      // Seed the process-global carrier the default resolver reads via getCarrierClient — proves the
      // default `onRouterTransitionStart` actually consults the carrier + records, not just no-throws.
      const client = fakeClient();
      setCarrierClient(client);
      onRouterTransitionStart('/settings', 'traverse');
      expect(client.addBreadcrumb).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'navigation',
          message: '/settings',
          data: expect.objectContaining({ href: '/settings', navigationType: 'traverse' }),
        }),
      );
    });
  });
});

describe('reportNextError (error.tsx / global-error.tsx / pages/_error boundaries, issue #254)', () => {
  afterEach(() => {
    launch.mockReset();
    setCarrierPendingLaunch(undefined);
  });

  const fake = () => {
    const logException = vi.fn(
      (_e: unknown, _o?: { mechanism?: string }): Promise<{ ok: true }> =>
        Promise.resolve({ ok: true }),
    );
    return { client: { logException } as never, logException };
  };

  it('reports a boundary error to the client with the uncaught mechanism', async () => {
    const { client, logException } = fake();
    const err = new Error('render failed');
    await reportNextError(err, { getClient: () => client });
    expect(logException).toHaveBeenCalledTimes(1);
    expect(logException.mock.calls[0]?.[0]).toBe(err);
    expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('react.error_boundary');
    expect('unhandled' in (logException.mock.calls[0]?.[1] ?? {})).toBe(false); // an error page is the recovery UI: handled
  });

  // Round 18 (a surviving mutant: `error instanceof Error ? undefined : ...` passed, every call-site test reported a string). A stack-
  // stripped Error, through a REAL client: the call site taken BEFORE the launch is awaited follows the marker in its crash.
  it('a stack-stripped Error, through a real client, is located by the call site taken before the await', async () => {
    setCarrierPendingLaunch(Promise.resolve());
    const report = vi.fn(async (_request: ReportingRequest) => ({ ok: true as const }));
    const client = createClient({
      triggerPipeline: { report } as never,
      scheduler: { setInterval: () => 'h', clearInterval: () => {} },
    });
    const error = new Error('stripped boundary error');
    error.stack = 'Error: stripped boundary error';
    function useEffectInErrorTsxStripped(): Promise<void> {
      return reportNextError(error, { getClient: () => client as never });
    }
    await useEffectInErrorTsxStripped();
    await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(1));
    const crash = report.mock.calls[0]?.[0].report.crash as {
      exception: { frames: Array<{ trace: string; data?: { member?: string } }> };
    };
    const [marker, caller] = crash.exception.frames;
    expect(marker?.trace).toBe('at stripped boundary error (<unknown>)');
    expect(caller?.data?.member).toBe('useEffectInErrorTsxStripped');
  });

  it('reports an Error from another realm, and still ignores a plain object', async () => {
    const { client, logException } = fake();
    const foreign = { name: 'TypeError', message: 'm', stack: 'TypeError: m\n    at f (a.js:1:1)' };
    await reportNextError(foreign, { getClient: () => client });
    expect(logException).toHaveBeenCalledTimes(1);
    await reportNextError({}, { getClient: () => client });
    expect(logException).toHaveBeenCalledTimes(1);
  });

  it('a string thrown into the boundary keeps the application call site, captured before the launch is awaited', async () => {
    setCarrierPendingLaunch(Promise.resolve());
    const logException = vi.fn(
      (_e: unknown, _o?: { callSiteStack?: string }): Promise<{ ok: true }> =>
        Promise.resolve({ ok: true }),
    );
    const client = { logException } as never;
    function useEffectInErrorTsx(): Promise<void> {
      return reportNextError('boom string', { getClient: () => client });
    }
    await useEffectInErrorTsx();
    const stack = logException.mock.calls[0]?.[1]?.callSiteStack;
    expect(stack).toContain('useEffectInErrorTsx');
    expect(stack).not.toMatch(/at (?:\S+\.)?reportNextError /);
  });

  it('WAITS for the launch the platform recorded on the carrier (also a direct launch(), not only registerClient)', async () => {
    let resolveLaunch: () => void = () => undefined;
    setCarrierPendingLaunch(new Promise<void>((r) => (resolveLaunch = r)));
    const { client, logException } = fake();
    let launched = false;
    const done = reportNextError(new Error('early'), {
      getClient: () => (launched ? client : undefined),
    });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(logException).not.toHaveBeenCalled();
    launched = true;
    resolveLaunch();
    await done;
    expect(logException).toHaveBeenCalledTimes(1);
  });

  it('with the launch still pending, nothing is reported however many ticks pass', async () => {
    setCarrierPendingLaunch(new Promise(() => undefined));
    const { client, logException } = fake();
    void reportNextError(new Error('x'), { getClient: () => client });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(logException).not.toHaveBeenCalled();
  });

  it('still reports (no throw, no rejection) when the launch rejected', async () => {
    const failed = Promise.reject(new Error('launch failed'));
    failed.catch(() => undefined);
    setCarrierPendingLaunch(failed);
    const { client, logException } = fake();
    await expect(
      reportNextError(new Error('x'), { getClient: () => client }),
    ).resolves.toBeUndefined();
    expect(logException).toHaveBeenCalledTimes(1);
  });

  it('ignores non-Error objects and nullish values (a getServerSideProps throw reaches _error as {})', async () => {
    const { client, logException } = fake();
    for (const v of [{}, { statusCode: 500 }, null, undefined]) {
      await reportNextError(v, { getClient: () => client });
    }
    expect(logException).not.toHaveBeenCalled();
  });

  it('reports a thrown primitive string', async () => {
    const { client, logException } = fake();
    await reportNextError('boom', { getClient: () => client });
    expect(logException).toHaveBeenCalledWith('boom', expect.anything());
  });

  it('never rejects when getClient throws', async () => {
    await expect(
      reportNextError(new Error('x'), {
        getClient: () => {
          throw new Error('app bug');
        },
      }),
    ).resolves.toBeUndefined();
  });

  it('resolves the carrier client by default (the README examples pass no getClient)', async () => {
    const { client, logException } = fake();
    setCarrierClient(client);
    try {
      const err = new Error('via carrier');
      await reportNextError(err);
      expect(logException).toHaveBeenCalledTimes(1);
      expect(logException.mock.calls[0]?.[0]).toBe(err);
    } finally {
      setCarrierClient(undefined);
    }
  });

  it('reports straight away when no launch is pending', async () => {
    const { client, logException } = fake();
    await reportNextError(new Error('x'), { getClient: () => client });
    expect(logException).toHaveBeenCalledTimes(1);
  });
});
