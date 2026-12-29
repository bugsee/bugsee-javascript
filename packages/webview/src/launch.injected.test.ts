import type { Scheduler } from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type BugseeWebViewLaunchOptions, launchWithSeams as launch } from './launch';

// The injected single-string script is built with `__BUGSEE_INJECTED_WEBVIEW__` (tsup.config.ts): it has no system traces, url
// trace, system events or HTTP-error detection (#1044). The npm build, without the define, keeps them (launch.test.ts).

type Message = {
  k: string;
  t?: string;
  caps?: string[];
  e?: Message[];
  p?: unknown;
};

/** A manual clock-less scheduler: `tick()` runs every interval once. */
function manualScheduler() {
  const tasks: Array<() => void> = [];
  const scheduler: Scheduler = {
    setInterval: (task) => {
      tasks.push(task);
      return tasks.length as unknown as ReturnType<Scheduler['setInterval']>;
    },
    clearInterval: () => {},
  };
  return {
    scheduler,
    tick: () => {
      for (const task of tasks) task();
    },
  };
}

const clients: Array<ReturnType<typeof launch>> = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.stop()));
  vi.unstubAllGlobals();
});

function start(over: Partial<BugseeWebViewLaunchOptions> = {}, injected = true) {
  if (injected) vi.stubGlobal('__BUGSEE_INJECTED_WEBVIEW__', true);
  const posted: string[] = [];
  const global: { BugseeBridge: { post(raw: string): void }; __bugsee_bridge?: unknown } = {
    BugseeBridge: { post: (raw) => posted.push(raw) },
  };
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const target = {
    querySelectorAll: () => [],
    body: {},
    navigator: { onLine: true },
    location: { href: 'https://app.example/a' },
    history: { pushState: () => {}, replaceState: () => {} },
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      listeners.set(type, (listeners.get(type) ?? new Set()).add(listener));
    },
    removeEventListener: (type: string, listener: (event: unknown) => void) => {
      listeners.get(type)?.delete(listener);
    },
  };
  const pushState = target.history.pushState;
  const clock = manualScheduler();
  const onError = vi.fn();
  const client = launch('tok', {
    global,
    window: target as never,
    document: target as never,
    scheduler: clock.scheduler,
    captureNetwork: false,
    carrier: {},
    onError,
    ...over,
  });
  clients.push(client);
  const messages = (): Message[] =>
    posted
      .map((raw) => JSON.parse(raw) as Message)
      .flatMap((m) => (m.k === 'batch' ? (m.e as Message[]) : [m]));
  return {
    client,
    onError,
    target,
    pushState,
    tick: clock.tick,
    emit: (type: string) => {
      for (const listener of listeners.get(type) ?? []) listener({ type });
    },
    control: (config: unknown) =>
      (global.__bugsee_bridge as { control(raw: string): void }).control(
        JSON.stringify({ b: 1, k: 'control', config }),
      ),
    caps: () => messages().find((m) => m.k === 'hello')?.caps as string[],
    types: () => new Set(messages().flatMap((m) => (m.k === 'entry' ? [m.t as string] : []))),
    errors: () => onError.mock.calls.map(([error]) => String((error as Error).message)),
  };
}

// The options both mobile hosts launch with today (Android `WebViewLaunchOptions`, iOS `BGSBridgeBootstrap`).
const HOST_OPTIONS = {
  captureSystemTraces: false,
  captureSystemEvents: false,
  detectHttpErrors: false,
} as const;

describe('the injected script’s launch (#1044)', () => {
  it('declares no system stream in `hello`, and writes none though they are on by default', () => {
    const page = start();
    page.emit('offline');
    page.tick();
    expect(page.caps()).toEqual(
      expect.arrayContaining(['log', 'network', 'events.user', 'input', 'breadcrumbs', 'crash']),
    );
    expect(page.caps()).not.toContain('traces.system');
    expect(page.caps()).not.toContain('events.system');
    expect([...page.types()].filter((t) => t.endsWith('.system'))).toEqual([]);
    expect(page.target.history.pushState).toBe(page.pushState); // no url trace: history is left alone
    expect(page.errors()).toEqual([]); // nothing was asked for
  });

  it('the npm build of the same launch does all of it', () => {
    const page = start({}, false);
    page.emit('offline');
    page.tick();
    expect(page.caps()).toEqual(expect.arrayContaining(['traces.system', 'events.system']));
    expect([...page.types()]).toEqual(expect.arrayContaining(['traces.system', 'events.system']));
    expect(page.target.history.pushState).not.toBe(page.pushState);
  });

  it('takes what the hosts pass today without a word, `hostOwnedTraces` in the reply included', () => {
    const page = start({ ...HOST_OPTIONS });
    page.control({
      hostOwnedTraces: ['battery', 'orientation'],
      capture: { captureSystemTraces: false, captureSystemEvents: false, captureLogs: false },
    });
    console.log('after the reply');
    expect(page.types().has('log')).toBe(false); // the reply was taken, not rejected
    expect(page.errors()).toEqual([]);
  });

  it.each([
    ['captureSystemTraces', true],
    ['captureSystemEvents', true],
    ['detectHttpErrors', true],
    ['captureUrl', true],
    ['captureUserIdle', true],
    ['urlSanitizer', (url: string) => url],
  ])('says once that it has no `%s` when a launch asks for it', (name, value) => {
    const page = start({ [name]: value } as Partial<BugseeWebViewLaunchOptions>);
    page.control({ capture: name.startsWith('captureSystem') ? { [name]: true } : {} });
    expect(page.errors()).toEqual([
      `Bugsee: the injected WebView script does not include ${name}; ignored.`,
    ]);
  });

  it.each([
    { urlSanitizer: null },
    { urlSanitizer: false },
    { urlSanitizer: (url: string) => url, captureUrl: false },
  ])('takes a sanitizer that asks for nothing without a word (%o)', (options) => {
    expect(start(options as Partial<BugseeWebViewLaunchOptions>).errors()).toEqual([]);
  });

  it('names everything asked for in the one message', () => {
    const page = start({ captureSystemEvents: true, detectHttpErrors: true });
    expect(page.errors()).toEqual([
      'Bugsee: the injected WebView script does not include captureSystemEvents, detectHttpErrors; ignored.',
    ]);
  });

  it.each([
    'captureSystemTraces',
    'captureSystemEvents',
  ])('says once that it has no `%s` when the reply switches on what the launch left at its default', (name) => {
    const page = start();
    page.control({ capture: { [name]: true } });
    page.control({ capture: { [name]: false } });
    page.control({ capture: { [name]: true } });
    expect(page.errors()).toEqual([
      `Bugsee: the injected WebView script does not include ${name}; ignored.`,
    ]);
  });

  it('says nothing for a reply that switches off, or sends no boolean, what the launch left at its default', () => {
    const page = start();
    page.control({ capture: { captureSystemTraces: false, captureSystemEvents: 'yes' } });
    expect(page.errors().filter((message) => message.includes('does not include'))).toEqual([]);
  });

  it('says nothing for a reply that switches on what the launch had off: it could not come on anyway', () => {
    const page = start({ ...HOST_OPTIONS });
    page.control({ capture: { captureSystemTraces: true, captureSystemEvents: true } });
    page.control({ capture: null });
    page.control({ capture: 'all' });
    page.control({});
    expect(page.errors()).toEqual([]);
  });

  it('does not report an HTTP server error, asked for or not', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('x', { status: 503 })),
    );
    const page = start({ detectHttpErrors: true, captureNetwork: true, reportTrigger: true });
    await fetch('https://api.example.com/orders');
    expect(page.types().has('network')).toBe(true);
    expect([...page.types()]).not.toContain('crash');
  });

  it('the npm build says nothing of the kind', () => {
    const page = start({ captureSystemEvents: true, detectHttpErrors: true }, false);
    page.control({ capture: { captureSystemTraces: true } });
    expect(page.errors()).toEqual([]);
  });
});
