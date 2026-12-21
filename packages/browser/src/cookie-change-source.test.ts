import type { BreadcrumbInput, OptionsContainer } from '@bugsee/core';
import { BugseeOption } from '@bugsee/protocol';
import { describe, expect, it, vi } from 'vitest';
import {
  cookieChangeBreadcrumb,
  cookieChangeSourceFor,
  createCookieChangeProvider,
  createCookieChangeSource,
} from './cookie-change-source';

function fakeStore() {
  const listeners = new Set<(event: never) => void>();
  return {
    addEventListener(type: string, l: (event: never) => void) {
      if (type === 'change') listeners.add(l);
    },
    removeEventListener(type: string, l: (event: never) => void) {
      if (type === 'change') listeners.delete(l);
    },
    fire(event: unknown) {
      for (const l of [...listeners]) l(event as never);
    },
    count: () => listeners.size,
  };
}

const noOptions = {} as OptionsContainer;

// A Chromium CHANGE entry (full attributes). Firefox/WebKit entries and deletions are the leaner shapes below.
const item = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  value: 'SECRET-VALUE-123',
  domain: null,
  path: '/',
  expires: null,
  secure: true,
  sameSite: 'lax',
  ...extra,
});

function setup() {
  const store = fakeStore();
  const source = createCookieChangeSource(store);
  const seen: unknown[] = [];
  const off = source.on('change', (d) => seen.push(d));
  return { store, source, seen, off };
}

describe('createCookieChangeSource', () => {
  it('listens only while subscribed', () => {
    const { store, off } = setup();
    expect(store.count()).toBe(1);
    off();
    expect(store.count()).toBe(0);
  });

  it('reports names and scope, never values', () => {
    const { store, seen } = setup();
    store.fire({
      changed: [item('theme', { domain: 'example.com', expires: 1_900_000_000_000 })],
      deleted: [{ name: 'lang' }], // the lean Firefox/WebKit deletion shape
    });
    expect(seen).toStrictEqual([
      {
        changed: [{ name: 'theme', domain: 'example.com', path: '/', session: false }],
        deleted: [{ name: 'lang' }],
        omitted: 0,
      },
    ]);
    expect(JSON.stringify(seen)).not.toContain('SECRET-VALUE-123');
  });

  it('redacts a name the key denylist flags, and clips long names, domains and paths', () => {
    const { store, seen } = setup();
    store.fire({
      changed: [
        item('session_token'),
        item('n'.repeat(500), { domain: 'd'.repeat(500), path: `/${'p'.repeat(500)}` }),
      ],
      deleted: [],
    });
    const [detail] = seen as Array<{ changed: Array<Record<string, unknown>> }>;
    expect(detail?.changed[0]?.name).toBe('<redacted>');
    expect(detail?.changed[1]).toStrictEqual({
      name: 'n'.repeat(64),
      domain: 'd'.repeat(100),
      path: `/${'p'.repeat(99)}`,
      session: true,
    });
  });

  it("never records the SDK's own cookie, and emits nothing when only it changed", () => {
    const { store, seen } = setup();
    store.fire({ changed: [item('bugsee_device_id')], deleted: [] });
    expect(seen).toStrictEqual([]);
    store.fire({ changed: [item('bugsee_device_id'), item('theme')], deleted: [] });
    expect(seen).toStrictEqual([
      { changed: [expect.objectContaining({ name: 'theme' })], deleted: [], omitted: 0 },
    ]);
  });

  it('caps the cookies per list and counts the rest', () => {
    const { store, seen } = setup();
    const many = Array.from({ length: 25 }, (_, i) => item(`c${i}`));
    store.fire({ changed: many, deleted: [...many, item('x')] });
    const [detail] = seen as Array<{ changed: unknown[]; deleted: unknown[]; omitted: number }>;
    expect(detail?.changed).toHaveLength(10);
    expect(detail?.deleted).toHaveLength(10);
    expect(detail?.omitted).toBe(15 + 16);
  });

  it('ignores an untrusted (script-dispatched) event and hostile shapes, never throwing', () => {
    const { store, seen } = setup();
    store.fire({ isTrusted: false, changed: [item('a')], deleted: [] });
    store.fire({ changed: 'nope', deleted: null });
    store.fire({ changed: [null, 5, { name: 7 }, item('ok')], deleted: [] });
    store.fire(null);
    store.fire({
      get changed() {
        throw new Error('hostile');
      },
    });
    expect(seen).toStrictEqual([
      { changed: [expect.objectContaining({ name: 'ok' })], deleted: [], omitted: 0 },
    ]);
  });

  it('reports only the attributes the engine gave (Firefox/WebKit entries are name + value)', () => {
    const { store, seen } = setup();
    store.fire({ changed: [{ name: 'a', value: 'LEAKY-1' }], deleted: [{ name: 'b', value: '' }] });
    expect(seen).toStrictEqual([
      { changed: [{ name: 'a' }], deleted: [{ name: 'b' }], omitted: 0 },
    ]);
    expect(JSON.stringify(seen)).not.toContain('LEAKY-1');
  });

  it('keeps the name of a Chromium cookie cleared to an empty value (full-attribute entries) and of its deletion', () => {
    const { store, seen } = setup();
    store.fire({
      changed: [{ name: 'foo', value: '', domain: null, path: '/', expires: null }],
      deleted: [],
    });
    store.fire({ changed: [], deleted: [{ name: 'foo', value: '', domain: null, path: '/' }] });
    expect(seen).toStrictEqual([
      { changed: [{ name: 'foo', path: '/', session: true }], deleted: [], omitted: 0 },
      { changed: [], deleted: [{ name: 'foo', path: '/' }], omitted: 0 },
    ]);
  });

  it('hides a nameless cookie: WebKit reports its VALUE as the name (with an empty value), Chromium/Firefox an empty name', () => {
    const { store, seen } = setup();
    store.fire({ changed: [{ name: 'NAMELESS-VALUE', value: '' }], deleted: [] }); // WebKit
    store.fire({ changed: [{ name: '', value: 'NAMELESS-VALUE' }], deleted: [] }); // Chromium, Firefox
    expect(seen).toStrictEqual([{ changed: [{ name: '<redacted>' }], deleted: [], omitted: 0 }]);
    expect(JSON.stringify(seen)).not.toContain('NAMELESS-VALUE');
  });

  it('hides a nameless WebKit cookie again when it is deleted, until it is set with a value', () => {
    const { store, seen } = setup();
    store.fire({ changed: [{ name: 'NAMELESS-VALUE', value: '' }], deleted: [] });
    store.fire({ changed: [], deleted: [{ name: 'NAMELESS-VALUE' }] });
    store.fire({ changed: [{ name: 'NAMELESS-VALUE', value: 'real' }], deleted: [] });
    store.fire({ changed: [], deleted: [{ name: 'NAMELESS-VALUE' }] });
    expect(seen.map((d) => JSON.stringify(d))).toStrictEqual([
      JSON.stringify({ changed: [{ name: '<redacted>' }], deleted: [], omitted: 0 }),
      JSON.stringify({ changed: [], deleted: [{ name: '<redacted>' }], omitted: 0 }),
      JSON.stringify({ changed: [{ name: 'NAMELESS-VALUE' }], deleted: [], omitted: 0 }),
      JSON.stringify({ changed: [], deleted: [{ name: 'NAMELESS-VALUE' }], omitted: 0 }),
    ]);
  });

  it('remembers at most 50 hidden names (the oldest is forgotten)', () => {
    const { store, seen } = setup();
    for (let i = 0; i < 51; i++)
      store.fire({ changed: [{ name: `n${i}`, value: '' }], deleted: [] });
    seen.length = 0;
    store.fire({ changed: [], deleted: [{ name: 'n0' }, { name: 'n1' }] });
    expect(seen).toStrictEqual([
      { changed: [], deleted: [{ name: 'n0' }, { name: '<redacted>' }], omitted: 0 },
    ]);
  });

  it('keeps a name that is hidden again fresh when the oldest is forgotten', () => {
    const { store, seen } = setup();
    for (let i = 0; i < 50; i++)
      store.fire({ changed: [{ name: `n${i}`, value: '' }], deleted: [] });
    store.fire({ changed: [{ name: 'n0', value: '' }], deleted: [] }); // n0 is now the newest
    store.fire({ changed: [{ name: 'n50', value: '' }], deleted: [] }); // evicts n1, not n0
    seen.length = 0;
    store.fire({ changed: [], deleted: [{ name: 'n0' }, { name: 'n1' }] });
    expect(seen).toStrictEqual([
      { changed: [], deleted: [{ name: '<redacted>' }, { name: 'n1' }], omitted: 0 },
    ]);
  });

  it('marks a persistent cookie session: false and a session one session: true', () => {
    const { store, seen } = setup();
    store.fire({
      changed: [
        { name: 'p', value: 'v', expires: 1_900_000_000_000 },
        { name: 's', value: 'v', expires: null },
        { name: 'x', value: 'v', expires: 'garbage' },
      ],
      deleted: [],
    });
    expect(seen).toStrictEqual([
      {
        changed: [{ name: 'p', session: false }, { name: 's', session: true }, { name: 'x' }],
        deleted: [],
        omitted: 0,
      },
    ]);
  });
});

describe('cookieChangeBreadcrumb', () => {
  it('builds a cookie.change breadcrumb of names', () => {
    const entry = (name: string) => ({ name, path: '/', session: true });
    expect(
      cookieChangeBreadcrumb({
        changed: [entry('a'), entry('b')],
        deleted: [entry('c')],
        omitted: 0,
      }),
    ).toStrictEqual({
      type: 'system',
      category: 'cookie.change',
      level: 'info',
      message: 'Cookie set a, b; deleted c',
      data: { changed: [entry('a'), entry('b')], deleted: [entry('c')], omitted: 0 },
    });
  });

  it('words a delete-only change and carries the suppressed count', () => {
    const crumb = cookieChangeBreadcrumb(
      {
        changed: [],
        deleted: [{ name: 'sid2' }],
        omitted: 0,
      },
      3,
    );
    expect(crumb.message).toBe('Cookie deleted sid2');
    expect(crumb.data).toMatchObject({ suppressed: 3 });
  });
});

describe('createCookieChangeProvider', () => {
  const detail = {
    changed: [{ name: 'a', path: '/', session: true }],
    deleted: [],
    omitted: 0,
  };
  function rig(now: () => number) {
    const store = fakeStore();
    const source = createCookieChangeSource(store);
    const crumbs: BreadcrumbInput[] = [];
    const provider = createCookieChangeProvider(source, (c) => crumbs.push(c), now);
    return { store, crumbs, provider };
  }
  const fire = (store: ReturnType<typeof fakeStore>) =>
    store.fire({ changed: [item('a')], deleted: [] });

  it('is controlled by captureBreadcrumbs and pumps while started', () => {
    const { store, crumbs, provider } = rig(() => 0);
    expect(provider.controllingOption).toBe(BugseeOption.CaptureBreadcrumbs);
    fire(store);
    expect(crumbs).toHaveLength(0);
    provider.start(noOptions);
    fire(store);
    expect(crumbs).toStrictEqual([cookieChangeBreadcrumb(detail)]);
    provider.stop();
    fire(store);
    expect(crumbs).toHaveLength(1);
    expect(store.count()).toBe(0);
  });

  it('allows 20 per 10 s, counts the rest, reports them on the next one, and resets with the window', () => {
    let t = 1000;
    const { store, crumbs, provider } = rig(() => t);
    provider.start(noOptions);
    for (let i = 0; i < 25; i++) fire(store);
    expect(crumbs).toHaveLength(20);
    t += 9_999;
    fire(store);
    expect(crumbs).toHaveLength(20); // still the same window
    t += 1;
    fire(store);
    expect(crumbs).toHaveLength(21);
    expect((crumbs[20]?.data as { suppressed?: number }).suppressed).toBe(6);
    fire(store);
    expect((crumbs[21]?.data as { suppressed?: number }).suppressed).toBeUndefined();
  });

  it('restarts with a clean budget', () => {
    const { store, crumbs, provider } = rig(() => 5);
    provider.start(noOptions);
    for (let i = 0; i < 22; i++) fire(store);
    provider.stop();
    provider.start(noOptions);
    fire(store);
    expect(crumbs).toHaveLength(21);
    expect((crumbs[20]?.data as { suppressed?: number }).suppressed).toBeUndefined();
  });

  it('defaults its clock to Date.now', () => {
    const spy = vi.spyOn(Date, 'now').mockReturnValue(42);
    try {
      const store = fakeStore();
      const crumbs: BreadcrumbInput[] = [];
      const provider = createCookieChangeProvider(createCookieChangeSource(store), (c) =>
        crumbs.push(c),
      );
      provider.start(noOptions);
      fire(store);
      expect(crumbs).toHaveLength(1);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('cookieChangeSourceFor', () => {
  it('self-skips without a window or without a usable cookieStore', () => {
    expect(cookieChangeSourceFor(undefined)).toBeUndefined();
    expect(cookieChangeSourceFor({})).toBeUndefined();
    expect(cookieChangeSourceFor({ cookieStore: {} })).toBeUndefined();
    expect(cookieChangeSourceFor({ cookieStore: null })).toBeUndefined();
  });

  it('shares one source per carrier', () => {
    const carrier = {};
    const win = { cookieStore: fakeStore() };
    const a = cookieChangeSourceFor(win, { carrier });
    expect(a).toBeDefined();
    expect(cookieChangeSourceFor(win, { carrier })).toBe(a);
  });

  it('reports a throwing cookieStore getter and returns undefined', () => {
    const onError = vi.fn();
    const win = {
      get cookieStore(): never {
        throw new Error('blocked');
      },
    };
    expect(cookieChangeSourceFor(win, { onError })).toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
