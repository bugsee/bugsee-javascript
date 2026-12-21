import { INSTANCE_LOCK_PREFIX, instanceLockName } from '@bugsee/browser-utils';
import { TraceName } from '@bugsee/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createWebStateSnapshotSource,
  MAX_LOCK_NAME_LENGTH,
  MAX_LOCKS_PER_LIST,
  WEB_LOCKS_QUERY_TIMEOUT_MS,
  type WebStateNavigator,
} from './web-state-snapshot';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const NOW = 1_720_000_000_000;
type Raw = { timestamp: number; name: string; value: Record<string, unknown> };
const run = async (nav: WebStateNavigator | undefined, timeoutMs?: number) => {
  const entries = await createWebStateSnapshotSource({
    ...(nav !== undefined ? { navigator: nav } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  })(NOW);
  return entries.map((e) => ({ type: e.type, timestamp: e.timestamp, data: e.data as Raw }));
};
const lockNav = (held: unknown, pending: unknown): WebStateNavigator => ({
  locks: { query: async () => ({ held, pending }) },
});

describe('web_locks', () => {
  it('reports held and pending application locks as a traces.system entry stamped with the report time', async () => {
    const out = await run(
      lockNav(
        [{ name: 'sync-db', mode: 'exclusive', clientId: 'a1' }],
        [{ name: 'sync-db', mode: 'shared', clientId: 'b2' }],
      ),
    );
    expect(out).toEqual([
      {
        type: 'traces.system',
        timestamp: NOW,
        data: {
          timestamp: NOW,
          name: TraceName.WEB_LOCKS,
          value: {
            held: [{ name: 'sync-db', mode: 'exclusive', client_id: 'a1' }],
            pending: [{ name: 'sync-db', mode: 'shared', client_id: 'b2' }],
          },
        },
      },
    ]);
  });

  it("leaves out the SDK's own coexistence locks and writes nothing when only those exist", async () => {
    const own = instanceLockName('tok', 'inst1');
    expect(own.startsWith(INSTANCE_LOCK_PREFIX)).toBe(true);
    expect(await run(lockNav([{ name: own, mode: 'exclusive' }], []))).toEqual([]);
    const out = await run(
      lockNav(
        [
          { name: own, mode: 'exclusive' },
          { name: 'mine', mode: 'exclusive' },
        ],
        [],
      ),
    );
    expect(out[0]?.data.value.held).toEqual([{ name: 'mine', mode: 'exclusive' }]);
  });

  it('writes the entry when only a lock is pending', async () => {
    const out = await run(lockNav([], [{ name: 'w', mode: 'exclusive' }]));
    expect(out[0]?.data.value).toEqual({ held: [], pending: [{ name: 'w', mode: 'exclusive' }] });
  });

  it('writes nothing for an empty snapshot', async () => {
    expect(await run(lockNav([], []))).toEqual([]);
    expect(await run(lockNav(undefined, undefined))).toEqual([]);
  });

  it('redacts a protocol-relative address used as a lock name', async () => {
    const out = await run(lockNav([{ name: '//u:pw@h.example/x', mode: 'exclusive' }], []));
    expect(JSON.stringify(out[0]?.data.value)).not.toContain('pw');
    expect(JSON.stringify(out[0]?.data.value)).toContain('h.example/x');
    for (const name of [' //u:pw@h.example/x', 'sync //u:pw@h.example/x']) {
      const spaced = await run(lockNav([{ name, mode: 'exclusive' }], []));
      expect(JSON.stringify(spaced[0]?.data.value)).not.toContain('pw');
    }
    const plain = await run(lockNav([{ name: '//not-a-url', mode: 'exclusive' }], []));
    expect(plain[0]?.data.value.held).toEqual([{ name: '//not-a-url', mode: 'exclusive' }]);
  });

  it('treats lock names as app data: scrubs URL secrets, clips length, defaults an unknown mode, clips client ids', async () => {
    const out = await run(
      lockNav(
        [
          {
            name: 'https://u:pw@h.example/x?token=SECRET',
            mode: 'weird',
            clientId: 'c'.repeat(500),
          },
          { name: 'n'.repeat(1000), mode: 'shared' },
        ],
        [],
      ),
    );
    const held = out[0]?.data.value.held as Array<{
      name: string;
      mode: string;
      client_id?: string;
    }>;
    expect(JSON.stringify(held[0])).not.toContain('SECRET');
    expect(JSON.stringify(held[0])).not.toContain('pw@');
    expect(held[0]?.mode).toBe('exclusive');
    expect(held[0]?.client_id).toHaveLength(MAX_LOCK_NAME_LENGTH);
    expect(held[1]?.name).toBe('n'.repeat(MAX_LOCK_NAME_LENGTH));
    expect(held[1]?.mode).toBe('shared');
    expect(held[1]).not.toHaveProperty('client_id');
  });

  it('scrubs before clipping: a credential straddling the cut is still redacted, and the result stays within the cap', async () => {
    const out = await run(
      lockNav(
        [
          { name: `https://admin:${'S3CRETpw'.repeat(20)}@db/x`, mode: 'exclusive' },
          { name: `${'a'.repeat(120)}?token=A&token=B&token=C&token=D`, mode: 'exclusive' },
        ],
        [],
      ),
    );
    const held = out[0]?.data.value.held as Array<{ name: string }>;
    expect(held[0]?.name).not.toContain('S3CRET');
    for (const h of held) expect(h.name.length).toBeLessThanOrEqual(MAX_LOCK_NAME_LENGTH);
  });

  it('caps each list and flags truncation only when something was cut', async () => {
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ name: `l${i}`, mode: 'exclusive' }));
    const capped = await run(lockNav(many(MAX_LOCKS_PER_LIST + 5), many(1)));
    const value = capped[0]?.data.value as {
      held: unknown[];
      pending: unknown[];
      truncated?: boolean;
    };
    expect(value.held).toHaveLength(MAX_LOCKS_PER_LIST);
    expect(value.pending).toHaveLength(1);
    expect(value.truncated).toBe(true);
    const pendingCut = await run(lockNav([], many(MAX_LOCKS_PER_LIST + 1)));
    expect(pendingCut[0]?.data.value.truncated).toBe(true);
    const exact = await run(lockNav(many(MAX_LOCKS_PER_LIST), []));
    expect(exact[0]?.data.value).not.toHaveProperty('truncated');
  });

  it('trailing SDK locks or nameless records after a full list do not set truncated', async () => {
    const full = Array.from({ length: MAX_LOCKS_PER_LIST }, (_, i) => ({
      name: `l${i}`,
      mode: 'exclusive',
    }));
    for (const tail of [{ name: 'bugsee/x/1', mode: 'exclusive' }, { mode: 'exclusive' }]) {
      const out = await run(lockNav([...full, tail], []));
      expect(out[0]?.data.value).not.toHaveProperty('truncated');
      expect((out[0]?.data.value.held as unknown[]).length).toBe(MAX_LOCKS_PER_LIST);
    }
  });

  it('keeps an application lock whose name merely starts like the SDK prefix', async () => {
    const out = await run(
      lockNav(
        [
          { name: 'bugsee-sync' },
          { name: 'bugsee' },
          { name: 'app/bugsee/x' },
          { name: 'bugsee/real-sdk' },
        ],
        [],
      ),
    );
    expect((out[0]?.data.value.held as Array<{ name: string }>).map((h) => h.name)).toEqual([
      'bugsee-sync',
      'bugsee',
      'app/bugsee/x',
    ]);
  });

  it('SDK locks do not count toward the cap', async () => {
    const own = Array.from({ length: 30 }, (_, i) => ({
      name: `bugsee/x/${i}`,
      mode: 'exclusive',
    }));
    const out = await run(lockNav([...own, { name: 'app', mode: 'exclusive' }], []));
    expect(out[0]?.data.value.held).toEqual([{ name: 'app', mode: 'exclusive' }]);
    expect(out[0]?.data.value).not.toHaveProperty('truncated');
  });

  it('skips malformed records and non-array lists', async () => {
    const out = await run(
      lockNav([null, 5, { mode: 'exclusive' }, { name: 7 }, { name: 'ok' }], 'nope'),
    );
    expect(out[0]?.data.value).toEqual({
      held: [{ name: 'ok', mode: 'exclusive' }],
      pending: [],
    });
  });

  it('gives up after the timeout, never delaying the report, and clears its timer when the query answers', async () => {
    vi.useFakeTimers();
    const never: WebStateNavigator = { locks: { query: () => new Promise(() => undefined) } };
    const pendingRun = run(never);
    await vi.advanceTimersByTimeAsync(WEB_LOCKS_QUERY_TIMEOUT_MS - 1);
    let settled = false;
    void pendingRun.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pendingRun).toEqual([]);

    const answered = run(lockNav([{ name: 'a', mode: 'exclusive' }], []));
    await vi.advanceTimersByTimeAsync(0);
    expect(await answered).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('honours a custom timeout', async () => {
    vi.useFakeTimers();
    const p = run({ locks: { query: () => new Promise(() => undefined) } }, 10);
    await vi.advanceTimersByTimeAsync(10);
    expect(await p).toEqual([]);
  });

  it('survives a rejecting query, a null answer and a missing query method', async () => {
    expect(await run({ locks: { query: () => Promise.reject(new Error('x')) } })).toEqual([]);
    expect(await run({ locks: { query: async () => undefined } })).toEqual([]);
    expect(await run({ locks: {} })).toEqual([]);
    expect(await run({})).toEqual([]);
  });

  it('survives a throwing locks getter and a synchronously throwing query, keeping user_activation', async () => {
    const hostile = {
      get locks(): never {
        throw new Error('hostile');
      },
      userActivation: { hasBeenActive: false, isActive: false },
    } as WebStateNavigator;
    expect((await run(hostile)).map((e) => e.data.name)).toEqual([TraceName.USER_ACTIVATION]);
    expect(
      await run({
        locks: {
          query: () => {
            throw new Error('sync');
          },
        },
      }),
    ).toEqual([]);
  });

  it('a throwing userActivation field leaves only that trace out, the locks are still reported', async () => {
    const nav = {
      ...lockNav([{ name: 'a' }], []),
      userActivation: {
        get hasBeenActive(): never {
          throw new Error('hostile');
        },
        isActive: true,
      },
    } as WebStateNavigator;
    expect((await run(nav)).map((e) => e.data.name)).toEqual([TraceName.WEB_LOCKS]);
  });

  it('a non-string clientId is left out instead of dropping the whole trace', async () => {
    const out = await run(lockNav([{ name: 'a', mode: 'exclusive', clientId: 42 }], []));
    expect(out[0]?.data.value.held).toEqual([{ name: 'a', mode: 'exclusive' }]);
  });

  it('treats a null navigator, null query answer and null userActivation as absent', async () => {
    expect(await run(null as unknown as WebStateNavigator)).toEqual([]);
    expect(await run({ locks: { query: async () => null as never } })).toEqual([]);
    expect(await run({ userActivation: null as never })).toEqual([]);
  });

  it('calls query with the lock manager as this', async () => {
    const locks = {
      query(this: unknown) {
        return Promise.resolve({ held: this === locks ? [{ name: 'a' }] : [], pending: [] });
      },
    };
    const out = await run({ locks });
    expect(out).toHaveLength(1);
  });
});

describe('user_activation', () => {
  it('reports hasBeenActive and isActive', async () => {
    const out = await run({ userActivation: { hasBeenActive: true, isActive: false } });
    expect(out).toEqual([
      {
        type: 'traces.system',
        timestamp: NOW,
        data: {
          timestamp: NOW,
          name: TraceName.USER_ACTIVATION,
          value: { has_been_active: true, is_active: false },
        },
      },
    ]);
    const other = await run({ userActivation: { hasBeenActive: false, isActive: true } });
    expect(other[0]?.data.value).toEqual({ has_been_active: false, is_active: true });
  });

  it('self-skips when absent or not boolean-shaped', async () => {
    expect(await run({})).toEqual([]);
    expect(await run({ userActivation: {} })).toEqual([]);
    expect(await run({ userActivation: { hasBeenActive: 1, isActive: 'y' } })).toEqual([]);
    expect(await run({ userActivation: { hasBeenActive: true } })).toEqual([]);
    expect(await run({ userActivation: { hasBeenActive: 'yes', isActive: true } })).toEqual([]);
  });

  it('survives a throwing getter', async () => {
    const nav = {
      get userActivation(): never {
        throw new Error('sandboxed');
      },
    } as WebStateNavigator;
    expect(await run(nav)).toEqual([]);
  });

  it('emits both entries together, the activation first (read before the locks wait)', async () => {
    const out = await run({
      ...lockNav([{ name: 'a' }], []),
      userActivation: { hasBeenActive: true, isActive: true },
    });
    expect(out.map((e) => e.data.name)).toEqual([TraceName.USER_ACTIVATION, TraceName.WEB_LOCKS]);
  });
});

describe('suppression (hostOwnedTraces)', () => {
  const nav: WebStateNavigator = {
    ...lockNav([{ name: 'a' }], []),
    userActivation: { hasBeenActive: true, isActive: true },
  };
  const names = async (suppressed: string[]) =>
    (
      await createWebStateSnapshotSource({
        navigator: nav,
        isSuppressed: (n) => suppressed.includes(n),
      })(NOW)
    ).map((e) => (e.data as Raw).name);

  it('does not even query the locks for a suppressed web_locks', async () => {
    const query = vi.fn(async () => ({ held: [{ name: 'a' }], pending: [] }));
    const out = await createWebStateSnapshotSource({
      navigator: { locks: { query } },
      isSuppressed: (n) => n === TraceName.WEB_LOCKS,
    })(NOW);
    expect(out).toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });

  it('drops exactly the suppressed names, checked live on every report', async () => {
    expect(await names([])).toEqual([TraceName.USER_ACTIVATION, TraceName.WEB_LOCKS]);
    expect(await names([TraceName.USER_ACTIVATION])).toEqual([TraceName.WEB_LOCKS]);
    expect(await names([TraceName.WEB_LOCKS])).toEqual([TraceName.USER_ACTIVATION]);
    expect(await names([TraceName.WEB_LOCKS, TraceName.USER_ACTIVATION])).toEqual([]);
  });
});

describe('suppression that throws', () => {
  it('drops the affected trace as suppressed and still never rejects', async () => {
    const out = await createWebStateSnapshotSource({
      navigator: {
        ...lockNav([{ name: 'a' }], []),
        userActivation: { hasBeenActive: true, isActive: true },
      },
      isSuppressed: (n) => {
        if (n === TraceName.WEB_LOCKS) throw new Error('boom');
        return false;
      },
    })(NOW);
    expect(out.map((e) => (e.data as Raw).name)).toEqual([TraceName.USER_ACTIVATION]);
  });
});

describe('global navigator', () => {
  it('reads the global navigator by default', async () => {
    vi.stubGlobal('navigator', { userActivation: { hasBeenActive: true, isActive: true } });
    const out = await createWebStateSnapshotSource()(NOW);
    expect(out).toHaveLength(1);
  });

  it('an explicit undefined navigator never falls back to the global one', async () => {
    vi.stubGlobal('navigator', { userActivation: { hasBeenActive: true, isActive: true } });
    expect(await createWebStateSnapshotSource({ navigator: undefined })(NOW)).toEqual([]);
  });

  it('is a no-op without a navigator or with a throwing global getter', async () => {
    vi.stubGlobal('navigator', undefined);
    expect(await createWebStateSnapshotSource()(NOW)).toEqual([]);
    vi.unstubAllGlobals();
    const desc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      get() {
        throw new Error('no');
      },
    });
    try {
      expect(await createWebStateSnapshotSource()(NOW)).toEqual([]);
    } finally {
      if (desc) Object.defineProperty(globalThis, 'navigator', desc);
      else delete (globalThis as { navigator?: unknown }).navigator;
    }
  });
});
