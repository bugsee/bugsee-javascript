import type { BreadcrumbInput, OptionsContainer } from '@bugsee/core';
import { BugseeOption } from '@bugsee/protocol';
import { describe, expect, it, vi } from 'vitest';
import {
  createNavigationApiProvider,
  createNavigationApiSource,
  type NavigationActivationDetail,
  type NavigationErrorDetail,
  navigationActivationBreadcrumb,
  navigationApiSourceFor,
  navigationErrorBreadcrumb,
} from './navigation-api-source';

function fakeEmitter() {
  const listeners = new Map<string, Set<(event: never) => void>>();
  return {
    addEventListener(type: string, l: (event: never) => void) {
      const set = listeners.get(type) ?? new Set();
      set.add(l);
      listeners.set(type, set);
    },
    removeEventListener(type: string, l: (event: never) => void) {
      listeners.get(type)?.delete(l);
    },
    fire(type: string, event: unknown = {}) {
      for (const l of [...(listeners.get(type) ?? [])]) l(event as never);
    },
    count: (type: string) => listeners.get(type)?.size ?? 0,
  };
}

function setup(activation?: Record<string, unknown> | null) {
  const navigation = Object.assign(fakeEmitter(), { activation });
  const target = fakeEmitter();
  const source = createNavigationApiSource({ navigation, target });
  const errors: NavigationErrorDetail[] = [];
  const activations: NavigationActivationDetail[] = [];
  const offs = [
    source.on('error', (d) => errors.push(d)),
    source.on('activation', (d) => activations.push(d)),
  ];
  return { navigation, target, source, errors, activations, offs };
}

describe('createNavigationApiSource', () => {
  it('listens only while subscribed and detaches on unsubscribe', () => {
    const { navigation, target, offs } = setup();
    expect(navigation.count('navigateerror')).toBe(1);
    expect(navigation.count('navigate')).toBe(1);
    expect(target.count('pagereveal')).toBe(1);
    expect(target.count('pageshow')).toBe(1);
    expect(target.count('pagehide')).toBe(1);
    for (const off of offs) off();
    expect(navigation.count('navigateerror')).toBe(0);
    expect(navigation.count('navigatesuccess')).toBe(0);
    expect(navigation.count('navigate')).toBe(0);
    expect(target.count('pagereveal')).toBe(0);
    expect(target.count('pageshow')).toBe(0);
    expect(target.count('pagehide')).toBe(0);
  });

  it('does nothing (and does not throw) without navigation or target', () => {
    const source = createNavigationApiSource({});
    const off = source.on('error', () => {});
    source.reportActivation();
    const seen: unknown[] = [];
    source.on('activation', (d) => seen.push(d));
    source.reportActivation();
    off();
    expect(seen).toStrictEqual([]);
  });

  it('forgets the destination of a navigation that succeeded', () => {
    const { navigation, target, errors } = setup();
    expect(navigation.count('navigatesuccess')).toBe(1);
    navigation.fire('navigate', { destination: { url: 'https://app.example.com/ok' } });
    navigation.fire('navigatesuccess');
    navigation.fire('navigateerror', {
      error: new Error('redirect aborted it before our navigate ran'),
    });
    expect(errors.map((e) => e.destination)).toStrictEqual(['']);
    expect(target.count('pagereveal')).toBe(1);
  });

  it('reports a failed navigation with the sanitized destination, error class and sanitized message', () => {
    const { navigation, errors } = setup();
    navigation.fire('navigate', {
      destination: { url: 'https://app.example.com/cb?token=abc123#access_token=zzz' },
    });
    navigation.fire('navigateerror', {
      error: new TypeError('failed loading https://api.example.com/x?password=hunter2'),
    });
    expect(errors).toStrictEqual([
      {
        destination: 'https://app.example.com/cb?token=%3Credacted%3E#access_token=%3Credacted%3E',
        errorName: 'TypeError',
        message: expect.any(String),
      },
    ]);
    expect(errors[0]?.message).toContain('failed loading');
    expect(errors[0]?.message).not.toContain('hunter2');
    expect(JSON.stringify(errors)).not.toContain('abc123');
  });

  it('clips the message and labels non-error thrown values by type', () => {
    const { navigation, errors } = setup();
    navigation.fire('navigateerror', {
      error: { name: 'N'.repeat(500), message: 'm'.repeat(5000) },
    });
    navigation.fire('navigateerror', { error: 'a string' });
    navigation.fire('navigateerror', { error: null });
    navigation.fire('navigateerror', { error: { name: 5, message: 5 } });
    navigation.fire('navigateerror', undefined);
    expect(errors[0]?.message).toHaveLength(300);
    expect(errors[0]?.errorName).toBe('Error');
    expect(errors.slice(1).map((e) => [e.errorName, e.message])).toStrictEqual([
      ['String', ''],
      ['Null', ''],
      ['Error', ''],
      ['Undefined', ''],
    ]);
  });

  it('sanitizes the error class and any address quoted in the message by the page-address policy', () => {
    const { navigation, errors } = setup();
    const named = new Error('x');
    named.name = 'token=abc123';
    const person = new Error('x');
    person.name = 'Jane Doe';
    navigation.fire('navigateerror', { error: named });
    navigation.fire('navigateerror', { error: person });
    const secret = new Error('x');
    secret.name = 'ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789';
    navigation.fire('navigateerror', { error: secret });
    // query-less absolute addresses: a local path (Electron) and a matrix-parameter session id
    navigation.fire('navigateerror', {
      error: new Error('failed file:///Users/bob/x.html and https://a.com/p;sid=SID8'),
    });
    navigation.fire('navigateerror', {
      error: new Error('could not load https://app.example.com/home?sid=SESSION42&page=2'),
    });
    navigation.fire('navigateerror', {
      error: new Error(
        'failed /account?ticket=TICKET9 and /cb#state=STATE7 and checkout?sid=SID5 and ?sid=SID6 and #sid=SID7',
      ),
    });
    expect(JSON.stringify(errors)).not.toContain('abc123');
    expect(JSON.stringify(errors)).not.toContain('Jane');
    expect(errors.slice(0, 2).map((e) => e.errorName)).toStrictEqual(['Error', 'Error']);
    expect(errors[2]?.errorName).not.toContain('ghp_'); // an identifier-shaped secret is still redacted
    expect(JSON.stringify(errors)).not.toContain('SESSION42');
    expect(JSON.stringify(errors)).not.toContain('TICKET9');
    expect(JSON.stringify(errors)).not.toContain('STATE7');
    for (const leaked of ['SID5', 'SID6', 'SID7', 'SID8', 'bob'])
      expect(JSON.stringify(errors)).not.toContain(leaked);
    expect(errors[4]?.message).toContain('https://app.example.com/home');
  });

  it('never takes a free-text name (a file name, a person) as the error class', () => {
    const { navigation, errors } = setup();
    navigation.fire('navigateerror', { error: { name: 'Jane Doe', message: 'x' } });
    navigation.fire('navigateerror', { error: { name: 'alice@example.com' } });
    expect(errors.map((e) => e.errorName)).toStrictEqual(['Error', 'Error']);
    expect(JSON.stringify(errors)).not.toContain('Jane');
    expect(JSON.stringify(errors)).not.toContain('alice');
  });

  it('does not leak half a secret when the message is longer than the clip or the input bound', () => {
    const jwt =
      'eyJhbGciOiJIUzI1NiJ9.eyJlbWFpbCI6ImFsaWNlQGV4YW1wbGUuY29tIn0.c2lnbmF0dXJlLXNpZ25hdHVyZS1zaWduYXR1cmU';
    const { navigation, errors } = setup();
    // straddles the 300-char output clip
    navigation.fire('navigateerror', { error: new Error(`${'a '.repeat(120)}token ${jwt}`) });
    // a secret longer than the 8192-char input bound: its readable head would reach the first 300 characters
    navigation.fire('navigateerror', {
      error: new Error(`eyJhbGciOiJIUzI1NiJ9.${'eyJlbWFpbCI6'.repeat(900)}.c2lnbmF0dXJl`),
    });
    for (const e of errors) {
      expect(e.message).not.toContain('eyJlbWFpbCI6');
      expect(e.message).not.toContain('eyJhbGciOi');
    }
    expect(errors).toHaveLength(2);
  });

  it('ignores an already-aborted navigate (a redirect inside the app listener) as the failed destination', () => {
    const { navigation, errors } = setup();
    const fresh = { aborted: false };
    navigation.fire('navigate', {
      destination: { url: 'https://app.example.com/new' },
      signal: fresh,
    });
    navigation.fire('navigate', {
      destination: { url: 'https://app.example.com/old' },
      signal: { aborted: true },
    });
    fresh.aborted = true; // a failing navigation's signal is already aborted when navigateerror fires
    navigation.fire('navigateerror', { error: new Error('new failed') });
    expect(errors.map((e) => e.destination)).toStrictEqual(['https://app.example.com/new']);
    // the stale aborted `/old` must not be left behind to be blamed for a later, unrelated failure
    const later = { aborted: false };
    navigation.fire('navigate', {
      destination: { url: 'https://app.example.com/later' },
      signal: later,
    });
    later.aborted = true;
    navigation.fire('navigateerror', { error: new Error('later failed') });
    expect(errors.map((e) => e.destination)).toStrictEqual([
      'https://app.example.com/new',
      'https://app.example.com/later',
    ]);
  });

  it('reports an unknown destination for a second error that no navigate preceded', () => {
    const { navigation, errors } = setup();
    navigation.fire('navigate', { destination: { url: 'https://app.example.com/a' } });
    navigation.fire('navigateerror', { error: new Error('1') }); // a redirect aborted it before our navigate ran
    navigation.fire('navigateerror', { error: new Error('2') });
    expect(errors.map((e) => e.destination)).toStrictEqual(['https://app.example.com/a', '']);
  });

  it('clips an over-bound secret-free message to the plain 300 characters', () => {
    const { navigation, errors } = setup();
    navigation.fire('navigateerror', { error: new Error('word '.repeat(3000)) });
    expect(errors[0]?.message).toBe('word '.repeat(60));
  });

  it('forgets the destination when the source is activated again (a relaunch)', () => {
    const { navigation, offs, source, errors } = setup();
    navigation.fire('navigate', { destination: { url: 'https://app.example.com/before' } });
    for (const off of offs) off();
    const off = source.on('error', (d) => errors.push(d));
    navigation.fire('navigateerror', { error: new Error('x') });
    off();
    expect(errors.map((e) => e.destination)).toStrictEqual(['']);
  });

  it('uses an empty destination when the navigate event has none or a hostile getter', () => {
    const { navigation, errors } = setup();
    navigation.fire('navigate', { destination: { url: 'https://app.example.com/stale' } });
    navigation.fire('navigate', {
      get destination() {
        throw new Error('hostile');
      },
    });
    navigation.fire('navigateerror', { error: new Error('x') });
    navigation.fire('navigate', { destination: { url: 7 } });
    navigation.fire('navigateerror', { error: new Error('y') });
    navigation.fire('navigate', undefined);
    navigation.fire('navigateerror', { error: new Error('z') });
    expect(errors.map((e) => e.destination)).toStrictEqual(['', '', '']);
  });

  it("is observe-only when the navigate event's signal getter is hostile", () => {
    const { navigation, errors } = setup();
    expect(() =>
      navigation.fire('navigate', {
        destination: { url: 'https://app.example.com/x' },
        get signal() {
          throw new Error('hostile');
        },
      }),
    ).not.toThrow();
    navigation.fire('navigateerror', { error: new Error('x') });
    expect(errors).toHaveLength(1);
  });

  it('attributes each failure to its own navigation when one supersedes another', () => {
    const { navigation, errors } = setup();
    const a = { aborted: false };
    const b = { aborted: false };
    navigation.fire('navigate', { destination: { url: 'https://app.example.com/a' }, signal: a });
    // the router starts B before A's failure is dispatched (nested or reordered listeners)
    navigation.fire('navigate', { destination: { url: 'https://app.example.com/b' }, signal: b });
    a.aborted = true;
    navigation.fire('navigateerror', { error: new Error('a aborted') });
    b.aborted = true; // a failing navigation's signal is already aborted when navigateerror fires
    navigation.fire('navigateerror', { error: new Error('b failed') });
    expect(errors.map((e) => e.destination)).toStrictEqual([
      'https://app.example.com/a',
      'https://app.example.com/b',
    ]);
  });

  it("does not borrow another navigation's destination for a failure it never saw", () => {
    const { navigation, errors } = setup();
    // a navigation that finished without a navigatesuccess (its signal never aborted) is left behind
    navigation.fire('navigate', {
      destination: { url: 'https://app.example.com/204' },
      signal: { aborted: false },
    });
    // a redirect failed before our navigate listener saw it: no aborted entry matches
    navigation.fire('navigateerror', { error: new Error('x') });
    expect(errors.map((e) => e.destination)).toStrictEqual(['']);
  });

  it('takes the first of equally-ranked aborted navigations (signals that report no abort order) and drops only the successful newest on navigatesuccess', () => {
    const { navigation, errors } = setup();
    const sig = (aborted: boolean) => ({ aborted });
    const [a, b, c] = [sig(false), sig(false), sig(false)];
    for (const [name, signal] of [
      ['a', a],
      ['b', b],
      ['c', c],
    ] as const) {
      navigation.fire('navigate', {
        destination: { url: `https://app.example.com/${name}` },
        signal,
      });
    }
    a.aborted = true;
    b.aborted = true;
    navigation.fire('navigatesuccess'); // c finished
    navigation.fire('navigateerror', { error: new Error('1') });
    navigation.fire('navigateerror', { error: new Error('2') });
    expect(errors.map((e) => e.destination)).toStrictEqual([
      'https://app.example.com/a',
      'https://app.example.com/b',
    ]);
  });

  it('blames the most recently aborted navigation, not a stale cancelled one that never got a terminal event', () => {
    const { navigation, errors } = setup();
    const stale = new AbortController(); // a cross-document navigation the user cancelled: never intercepted
    const failing = new AbortController();
    navigation.fire('navigate', {
      destination: { url: 'https://app.example.com/cancelled' },
      signal: stale.signal,
    });
    stale.abort();
    navigation.fire('navigate', {
      destination: { url: 'https://app.example.com/failing' },
      signal: failing.signal,
    });
    failing.abort(); // aborts just before navigateerror
    navigation.fire('navigateerror', { error: new Error('handler rejected') });
    expect(errors.map((e) => e.destination)).toStrictEqual(['https://app.example.com/failing']);
  });

  it('still attributes a failure when the signal cannot report its abort', () => {
    const { navigation, errors } = setup();
    const signal = {
      aborted: false,
      addEventListener() {
        throw new Error('hostile');
      },
    };
    navigation.fire('navigate', { destination: { url: 'https://app.example.com/x' }, signal });
    signal.aborted = true;
    navigation.fire('navigateerror', { error: new Error('x') });
    expect(errors.map((e) => e.destination)).toStrictEqual(['https://app.example.com/x']);
  });

  it('keeps at most 8 unfinished navigations', () => {
    const { navigation, errors } = setup();
    for (let i = 0; i < 12; i += 1) {
      navigation.fire('navigate', { destination: { url: `https://app.example.com/${i}` } });
    }
    for (let i = 0; i < 9; i += 1) navigation.fire('navigateerror', { error: new Error('x') });
    // newest first, then (no aborted signals) newest remaining; the 4 oldest were dropped
    expect(errors.map((e) => e.destination).slice(0, 8)).toStrictEqual(
      [11, 10, 9, 8, 7, 6, 5, 4].map((i) => `https://app.example.com/${i}`),
    );
    expect(errors[8]?.destination).toBe('');
  });

  it('never throws out of the event when the error getter is hostile', () => {
    const { navigation, errors } = setup();
    expect(() =>
      navigation.fire('navigateerror', {
        get error() {
          throw new Error('hostile');
        },
      }),
    ).not.toThrow();
    expect(errors).toStrictEqual([]);
  });

  it('reports the activation once, sanitized, and again for each new reveal of the page', () => {
    const activation = {
      navigationType: 'reload',
      from: { url: 'https://app.example.com/a?token=abc123' },
      entry: { url: 'https://app.example.com/b#code=xyz' },
    };
    const { navigation, target, source, activations } = setup(activation);
    source.reportActivation();
    source.reportActivation(); // the same reveal: not repeated
    target.fire('pagereveal'); // nor by pagereveal
    target.fire('pageshow', { persisted: true });
    expect(activations).toStrictEqual([
      {
        navigationType: 'reload',
        from: 'https://app.example.com/a?token=%3Credacted%3E',
        entry: 'https://app.example.com/b#code=%3Credacted%3E',
      },
    ]);
    expect(JSON.stringify(activations)).not.toContain('abc123');
    expect(JSON.stringify(activations)).not.toContain('xyz');
    // a back/forward-cache restore: the browser may update the SAME activation object in place
    const mutable = navigation.activation as Record<string, unknown>;
    mutable.navigationType = 'traverse';
    mutable.from = null;
    mutable.entry = { url: 'https://app.example.com/c' };
    target.fire('pagehide');
    target.fire('pagereveal');
    target.fire('pageshow', { persisted: true }); // Firefox has no pagereveal; Chrome fires both: one record
    expect(activations).toHaveLength(2);
    expect(activations[1]).toStrictEqual({
      navigationType: 'traverse',
      from: '',
      entry: 'https://app.example.com/c',
    });
    target.fire('pageshow', { persisted: false }); // a plain show is not a restore
    target.fire('pageshow', undefined);
    target.fire('pagehide');
    target.fire('pageshow', { persisted: false });
    expect(activations).toHaveLength(2);
    target.fire('pageshow', { persisted: true });
    expect(activations).toHaveLength(3);
    source.reportActivation(true); // a new session re-records the same reveal
    expect(activations).toHaveLength(4);
  });

  it('records the real activation of a prerendered page the user then opens (values change, no pagehide)', () => {
    const { navigation, target, source, activations } = setup({
      navigationType: 'push',
      from: null,
      entry: { url: 'https://app.example.com/prerendered' },
    });
    source.reportActivation(true); // the launch read happened while prerendering
    Object.assign(navigation.activation as object, {
      from: { url: 'https://app.example.com/where-the-user-was' },
    });
    target.fire('pagereveal'); // activation: the values are now the real ones
    target.fire('pageshow', { persisted: true }); // the same reveal again: nothing new
    expect(activations.map((a) => a.from)).toStrictEqual([
      '',
      'https://app.example.com/where-the-user-was',
    ]);
  });

  it('maps an unknown navigationType to empty and ignores an absent or null activation', () => {
    const a = setup({ navigationType: 'weird', from: null, entry: null });
    a.source.reportActivation();
    expect(a.activations).toStrictEqual([{ navigationType: '', from: '', entry: '' }]);
    const b = setup(null);
    b.source.reportActivation();
    const c = setup(undefined);
    c.source.reportActivation();
    expect(b.activations).toStrictEqual([]);
    expect(c.activations).toStrictEqual([]);
  });

  it('is observe-only when the activation getter throws', () => {
    const navigation = fakeEmitter();
    Object.defineProperty(navigation, 'activation', {
      get() {
        throw new Error('hostile');
      },
    });
    const source = createNavigationApiSource({ navigation });
    source.on('activation', () => {});
    expect(() => source.reportActivation()).not.toThrow();
  });
});

describe('breadcrumbs', () => {
  it('builds the error breadcrumb', () => {
    expect(
      navigationErrorBreadcrumb({
        destination: 'https://a.test/x',
        errorName: 'TypeError',
        message: 'boom',
      }),
    ).toStrictEqual({
      type: 'error',
      category: 'navigation.error',
      level: 'error',
      message: 'Navigation to https://a.test/x failed: TypeError: boom',
      data: { destination: 'https://a.test/x', errorName: 'TypeError', message: 'boom' },
    });
    expect(navigationErrorBreadcrumb({ destination: '', errorName: '', message: '' }).message).toBe(
      'Navigation failed: Error',
    );
  });

  it('records no breadcrumb for an AbortError (a superseded navigation) but still spends its entry', () => {
    const { navigation, errors } = setup();
    const a = { aborted: false };
    const b = { aborted: false };
    navigation.fire('navigate', { destination: { url: 'https://app.example.com/a' }, signal: a });
    a.aborted = true;
    navigation.fire('navigateerror', {
      error: new DOMException('Navigation was aborted', 'AbortError'),
    });
    expect(errors).toStrictEqual([]);
    navigation.fire('navigate', { destination: { url: 'https://app.example.com/b' }, signal: b });
    b.aborted = true;
    navigation.fire('navigateerror', { error: new TypeError('b failed') });
    expect(errors.map((e) => [e.destination, e.errorName])).toStrictEqual([
      ['https://app.example.com/b', 'TypeError'],
    ]);
  });

  it('builds the activation breadcrumb', () => {
    expect(
      navigationActivationBreadcrumb({
        navigationType: 'reload',
        from: '',
        entry: 'https://a.test/',
      }),
    ).toStrictEqual({
      type: 'navigation',
      category: 'navigation.activation',
      level: 'info',
      message: 'Page activated by reload',
      data: { navigationType: 'reload', from: '', entry: 'https://a.test/' },
    });
    expect(
      navigationActivationBreadcrumb({ navigationType: '', from: '', entry: '' }).message,
    ).toBe('Page activated by navigation');
  });
});

describe('createNavigationApiProvider', () => {
  const noOptions = {} as OptionsContainer;

  it('is gated by captureBreadcrumbs and records the launch activation and errors while started', () => {
    const { navigation, source, offs } = setup({
      navigationType: 'reload',
      from: null,
      entry: { url: 'https://a.test/' },
    });
    const crumbs: BreadcrumbInput[] = [];
    const provider = createNavigationApiProvider(source, (c) => crumbs.push(c));
    expect(provider.controllingOption).toBe(BugseeOption.CaptureBreadcrumbs);
    provider.start(noOptions);
    expect(crumbs.map((c) => c.category)).toStrictEqual(['navigation.activation']);
    navigation.fire('navigateerror', { error: new Error('nope') });
    expect(crumbs.map((c) => c.category)).toStrictEqual([
      'navigation.activation',
      'navigation.error',
    ]);
    for (const off of offs) off(); // the helper's own subscribers; the provider's are all that is left
    expect(navigation.count('navigateerror')).toBe(1);
    provider.stop();
    expect(navigation.count('navigateerror')).toBe(0);
    // a relaunch (the source outlives the session on the carrier) records how THIS page was loaded again
    provider.start(noOptions);
    expect(crumbs.filter((c) => c.category === 'navigation.activation')).toHaveLength(2);
    provider.stop();
    navigation.fire('navigateerror', { error: new Error('late') });
    expect(crumbs).toHaveLength(3);
  });
});

describe('navigationApiSourceFor', () => {
  it('self-skips without a window or a Navigation API', () => {
    expect(navigationApiSourceFor(undefined)).toBeUndefined();
    const onError = vi.fn();
    expect(navigationApiSourceFor(undefined, { onError })).toBeUndefined();
    expect(onError).not.toHaveBeenCalled(); // no window is not a failure to report
    expect(navigationApiSourceFor({})).toBeUndefined();
    expect(navigationApiSourceFor({ navigation: {} })).toBeUndefined();
    // both listener methods are needed: a half-API is no API (activation would have nothing to detach from)
    expect(navigationApiSourceFor({ navigation: { addEventListener() {} } })).toBeUndefined();
    expect(navigationApiSourceFor({ navigation: { removeEventListener() {} } })).toBeUndefined();
  });

  it('shares one source per carrier and wires the window for pagereveal', () => {
    const navigation = fakeEmitter();
    const win = Object.assign(fakeEmitter(), { navigation });
    const carrier = {};
    const a = navigationApiSourceFor(win, { carrier });
    const b = navigationApiSourceFor(win, { carrier });
    expect(a).toBeDefined();
    expect(a).toBe(b);
    const off = a?.on('error', () => {});
    expect(navigation.count('navigateerror')).toBe(1);
    expect(win.count('pagereveal')).toBe(1);
    off?.();
  });

  it('omits the pagereveal target when the window has only half a listener API', () => {
    const navigation = fakeEmitter();
    const source = navigationApiSourceFor({ navigation, addEventListener() {} }, { carrier: {} });
    const off = source?.on('error', () => {});
    expect(navigation.count('navigateerror')).toBe(1);
    off?.(); // would throw on a target without removeEventListener
  });

  it('omits the pagereveal target when the window has no listener API', () => {
    const navigation = fakeEmitter();
    const source = navigationApiSourceFor({ navigation }, { carrier: {} });
    const off = source?.on('error', () => {});
    expect(navigation.count('navigateerror')).toBe(1);
    off?.();
  });

  it('reports a hostile navigation getter through onError and self-skips', () => {
    const onError = vi.fn();
    const win = {
      get navigation(): never {
        throw new Error('hostile');
      },
    };
    expect(navigationApiSourceFor(win, { onError })).toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
