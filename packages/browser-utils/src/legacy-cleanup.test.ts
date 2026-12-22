import { describe, expect, it, vi } from 'vitest';
import { bucketLockName, instanceLockName, legacyCleanupLockName } from './instance-coexistence';
import {
  cleanPass,
  cleanupLegacyDatabases,
  LEGACY_CLEANUP_MIN_AGE_MS,
  type LegacyCleanupDeps,
  type PassReport,
} from './legacy-cleanup';
import type { WebLockLiveness } from './web-lock-liveness';

const CLEAN: PassReport = {
  sawLive: false,
  partial: false,
  errors: 0,
  lateOutstanding: false,
  discovered: 0,
};

describe('cleanPass', () => {
  it('is clean only when nothing was seen, partial, failed or owed', () => {
    expect(cleanPass(CLEAN)).toBe(true);
    expect(cleanPass({ ...CLEAN, sawLive: true })).toBe(false);
    expect(cleanPass({ ...CLEAN, partial: true })).toBe(false);
    expect(cleanPass({ ...CLEAN, errors: 1 })).toBe(false);
    expect(cleanPass({ ...CLEAN, lateOutstanding: true })).toBe(false);
  });
  it('the default minimum age is a week', () => {
    expect(LEGACY_CLEANUP_MIN_AGE_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });
});

const store = (initial: Record<string, string> = {}) => {
  const map = new Map(Object.entries(initial));
  return {
    map,
    storage: {
      get length() {
        return map.size;
      },
      key: (i: number) => [...map.keys()][i] ?? null,
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
    },
  };
};

const liveness = (held: string[] | undefined, available = true): WebLockLiveness => ({
  available,
  holdSelf: () => () => {},
  recoverIfDead: async () => false,
  heldNames: async () => held,
  tryExclusive: async (_name, fn) => {
    await fn();
    return true;
  },
});

const TOKEN = 't';
const NS = 'bugsee-markers-ns';
const deps = (over: Partial<LegacyCleanupDeps> = {}) => {
  const log: string[] = [];
  const s = store({ 'bugsee-legacy-cleanup:x': 'unused' });
  const factory = {
    deleteDatabase: (name: string) => {
      log.push(`delete ${name}`);
      const request = {} as IDBOpenDBRequest;
      queueMicrotask(() => (request.onsuccess as () => void)());
      return request;
    },
  } as unknown as IDBFactory;
  const value: LegacyCleanupDeps = {
    appToken: TOKEN,
    instanceId: 'me',
    report: CLEAN,
    liveness: liveness([]),
    minAgeMs: 0,
    now: () => 1000,
    presentNames: async () => ['db-a', 'db-b'],
    listKeys: async () => [],
    closeStores: async () => {
      log.push('close');
    },
    indexedDB: () => factory,
    storage: s.storage,
    journalNamespace: NS,
    withDeadline: (work) => work,
    journalTtlMs: 1000,
    ...over,
  };
  return { value, log, s };
};
const clockOf = (s: ReturnType<typeof store>) =>
  [...s.map.entries()].filter(
    ([k]) => k.startsWith('bugsee-legacy-cleanup:') && k !== 'bugsee-legacy-cleanup:x',
  );

describe('cleanupLegacyDatabases', () => {
  it('first sight of a drained set only starts the clock', async () => {
    const { value, log, s } = deps();
    expect(await cleanupLegacyDatabases(value)).toBe('too-young');
    expect(log).toEqual([]);
    expect(clockOf(s)).toHaveLength(1);
  });

  it('closes its own connections, THEN deletes every database in order, then clears the clock', async () => {
    const { value, log, s } = deps();
    await cleanupLegacyDatabases(value);
    expect(await cleanupLegacyDatabases(value)).toBe('deleted');
    expect(log).toEqual(['close', 'delete db-a', 'delete db-b']);
    expect(clockOf(s)).toEqual([]);
  });

  it('sweeps ONLY the legacy journal namespace (:p: and :t:), not the bucket’s nested one nor other keys', async () => {
    const { value, s } = deps();
    for (const [k, v] of Object.entries({
      [`${NS}:p:a/b`]: '1|{}',
      [`${NS}:t:a/c`]: '5',
      [`${NS}:bucket:p:x/y`]: `${Date.now()}|{}`,
      [`${NS}:bucket:t:x/z`]: '5',
      'other:p:k': 'v',
    }))
      s.map.set(k, v);
    await cleanupLegacyDatabases(value);
    await cleanupLegacyDatabases(value);
    expect([...s.map.keys()].filter((k) => !k.startsWith('bugsee-legacy-cleanup:')).sort()).toEqual(
      [`${NS}:bucket:p:x/y`, `${NS}:bucket:t:x/z`, 'other:p:k'].sort(),
    );
  });

  it('a pass that found leftovers (an older SDK produced data) starts the quiet period over, even past the age', async () => {
    const { value, s, log } = deps();
    await cleanupLegacyDatabases(value);
    const wasStampedAt = clockOf(s)[0]?.[1];
    expect(wasStampedAt).toBe('1000');
    const later = { ...value, now: () => 5000, report: { ...CLEAN, discovered: 2 } };
    expect(await cleanupLegacyDatabases(later)).toBe('too-young');
    expect(clockOf(s)[0]?.[1]).toBe('5000'); // started over from now, not deleted
    expect(log).toEqual([]);
  });

  it('a journal put exactly at the TTL is live, one millisecond older is not', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(10_000);
      const edge = deps(); // journalTtlMs 1000
      edge.s.map.set(`${NS}:p:x/1`, '9000|{}');
      expect(await cleanupLegacyDatabases(edge.value)).toBe('not-drained');
      const past = deps();
      past.s.map.set(`${NS}:p:x/1`, '8999|{}');
      expect(await cleanupLegacyDatabases(past.value)).toBe('too-young');
    } finally {
      vi.useRealTimers();
    }
  });

  it('the sweep keeps a LIVE journaled put an older tab wrote while the delete ran, and removes tombstones and expired puts', async () => {
    const { value, s } = deps();
    await cleanupLegacyDatabases(value);
    const live = `${NS}:p:late/mk`;
    s.map.set(live, `${Date.now()}|{}`);
    s.map.set(`${NS}:p:old/mk`, '1|{}');
    s.map.set(`${NS}:t:old/x`, '5');
    // the live put lands after the final journal check, i.e. while the delete runs
    const racing = {
      ...value,
      indexedDB: () =>
        ({
          deleteDatabase: () => {
            const request = {} as IDBOpenDBRequest;
            queueMicrotask(() => (request.onsuccess as () => void)());
            return request;
          },
        }) as unknown as IDBFactory,
      listKeys: async () => {
        s.map.delete(live); // not there for the checks...
        return [];
      },
      closeStores: async () => {
        s.map.set(live, `${Date.now()}|{}`); // ...journaled just before the delete
      },
    };
    expect(await cleanupLegacyDatabases(racing)).toBe('deleted');
    expect([...s.map.keys()].filter((k) => k.startsWith(NS))).toEqual([live]);
  });

  it('a listing that never answers is a failure that releases the cleanup lock, not a hang', async () => {
    const { value, log } = deps({
      listKeys: () => new Promise<string[]>(() => {}),
      // the presence check answers; the key listing misses its deadline
      withDeadline: (() => {
        let call = 0;
        return async (work: Promise<unknown>, fallback: unknown) =>
          ++call === 1 ? work : fallback;
      })() as LegacyCleanupDeps['withDeadline'],
    });
    expect(await cleanupLegacyDatabases(value)).toBe('failed');
    expect(log).toEqual([]);
  });

  it('a delete that never answers is reported as blocked (it is as queued)', async () => {
    const { value } = deps({
      withDeadline: async (work, fallback) =>
        (await Promise.race([work, new Promise((r) => setTimeout(() => r(fallback), 5))])) as never,
    });
    await cleanupLegacyDatabases(value);
    const silent = { deleteDatabase: () => ({}) as IDBOpenDBRequest } as unknown as IDBFactory;
    expect(await cleanupLegacyDatabases({ ...value, indexedDB: () => silent })).toBe('blocked');
  });

  it('databases a peer already deleted: nothing to do, the clock is cleared; a listing that fails or hangs is a failure', async () => {
    const { value, s, log } = deps({ presentNames: async () => [] });
    s.map.set(`bugsee-legacy-cleanup:${'0'.repeat(8)}`, 'x'); // another token's, left alone
    await cleanupLegacyDatabases({ ...value, presentNames: async () => ['db-a'] }); // starts the clock
    expect(clockOf(s)).toHaveLength(2);
    expect(await cleanupLegacyDatabases(value)).toBe('gone');
    expect(clockOf(s)).toHaveLength(1);
    expect(log).toEqual([]);
    const only = deps({ presentNames: async () => ['db-b'] });
    await cleanupLegacyDatabases(only.value);
    expect(await cleanupLegacyDatabases(only.value)).toBe('deleted');
    expect(only.log).toEqual(['close', 'delete db-b']); // only what exists now
    const bad = deps({
      presentNames: async () => {
        throw new Error('x');
      },
    });
    expect(await cleanupLegacyDatabases(bad.value)).toBe('failed');
    const hang = deps({
      presentNames: () => new Promise<string[]>(() => {}),
      withDeadline: async (_w, f) => f,
    });
    expect(await cleanupLegacyDatabases(hang.value)).toBe('failed');
  });

  it('a partial pass resets the clock and reports why', async () => {
    const { value, s } = deps();
    await cleanupLegacyDatabases(value);
    expect(await cleanupLegacyDatabases({ ...value, report: { ...CLEAN, partial: true } })).toBe(
      'incomplete-pass',
    );
    expect(clockOf(s)).toEqual([]);
    await cleanupLegacyDatabases(value);
    expect(await cleanupLegacyDatabases({ ...value, report: { ...CLEAN, sawLive: true } })).toBe(
      'live-sibling',
    );
    expect(clockOf(s)).toEqual([]);
  });

  it('the held locks are read after the key listing: an older SDK that launches during a slow listing is seen', async () => {
    const held: string[] = [];
    const d = deps({
      liveness: { ...liveness(held), heldNames: async () => [...held] },
      listKeys: async () => {
        held.push(instanceLockName(TOKEN, 'arrived-during-listing'));
        return [];
      },
    });
    expect(await cleanupLegacyDatabases(d.value)).toBe('live-sibling');
  });

  it('an older instance lock (no bucket companion) blocks; one WITH the companion, and our own lock, do not', async () => {
    const mk = (held: string[]) => deps({ liveness: liveness(held) });
    const older = mk([instanceLockName(TOKEN, 'older')]);
    expect(await cleanupLegacyDatabases(older.value)).toBe('live-sibling');
    const newer = mk([
      instanceLockName(TOKEN, 'newer'),
      bucketLockName(TOKEN, 'newer'),
      instanceLockName(TOKEN, 'me'),
      bucketLockName(TOKEN, 'me'),
      legacyCleanupLockName(TOKEN),
      instanceLockName('another-token', 'x'),
      'something-else',
    ]);
    expect(await cleanupLegacyDatabases(newer.value)).toBe('too-young');
    // our own instance lock alone (its companion not granted yet) is not an older tab either
    const own = mk([instanceLockName(TOKEN, 'me')]);
    expect(await cleanupLegacyDatabases(own.value)).toBe('too-young');
  });

  it('keys left, or a live pending journal put, are not drained; an EXPIRED put is', async () => {
    expect(await cleanupLegacyDatabases(deps({ listKeys: async () => ['x/1'] }).value)).toBe(
      'not-drained',
    );
    const live = deps();
    live.s.map.set(`${NS}:p:x/1`, `${Date.now()}|{}`);
    expect(await cleanupLegacyDatabases(live.value)).toBe('not-drained');
    const expired = deps();
    expired.s.map.set(`${NS}:p:x/1`, '1|{}');
    expired.s.map.set(`${NS}:p:x/2`, 'no-stamp');
    expect(await cleanupLegacyDatabases(expired.value)).toBe('too-young');
  });

  it('the quiescence re-check (right before the delete) catches what appeared since the first look', async () => {
    // an older tab appears between the two looks
    let looks = 0;
    const flipping = (second: string[]): WebLockLiveness => ({
      ...liveness([]),
      heldNames: async () => (++looks === 1 ? [] : second),
    });
    const a = deps({ liveness: flipping([instanceLockName(TOKEN, 'older')]) });
    await cleanupLegacyDatabases(a.value); // starts the clock
    looks = 0;
    expect(await cleanupLegacyDatabases(a.value)).toBe('live-sibling');
    expect(clockOf(a.s)).toEqual([]);
    expect(a.log).toEqual([]);
    // a key appears between the two looks
    let lists = 0;
    const b = deps({ listKeys: async () => (++lists > 2 ? ['late/1'] : []) });
    await cleanupLegacyDatabases(b.value); // list 1: starts the clock
    expect(await cleanupLegacyDatabases(b.value)).toBe('not-drained'); // the third list, the re-check, finds it
    expect(clockOf(b.s)).toEqual([]);
    expect(b.log).toEqual([]);
    // a look that fails on the second round is a failure, with nothing deleted and the clock kept
    let rounds = 0;
    const c = deps({
      listKeys: async () => {
        if (++rounds > 2) throw new Error('gone');
        return [];
      },
    });
    await cleanupLegacyDatabases(c.value);
    expect(await cleanupLegacyDatabases(c.value)).toBe('failed');
    expect(c.log).toEqual([]);
  });

  it('a journal that cannot be read counts as pending (fail closed)', async () => {
    const angry = {
      length: 1,
      key: () => {
        throw new Error('x');
      },
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    };
    expect(await cleanupLegacyDatabases(deps({ storage: angry }).value)).toBe('not-drained');
  });

  it('a listing that fails is a failure, not a delete', async () => {
    const { value, log } = deps({
      listKeys: async () => {
        throw new Error('idb gone');
      },
    });
    expect(await cleanupLegacyDatabases(value)).toBe('failed');
    expect(log).toEqual([]);
  });

  it('is unsupported without Web Locks, without a listing of held locks, or without storage', async () => {
    expect(await cleanupLegacyDatabases(deps({ liveness: liveness([], false) }).value)).toBe(
      'unsupported',
    );
    expect(await cleanupLegacyDatabases(deps({ liveness: liveness(undefined) }).value)).toBe(
      'unsupported',
    );
    expect(await cleanupLegacyDatabases(deps({ storage: undefined }).value)).toBe('unsupported');
  });

  it('is unsupported (nothing deleted) when the host has no deleteDatabase', async () => {
    const a = deps({ indexedDB: () => undefined });
    await cleanupLegacyDatabases(a.value);
    expect(await cleanupLegacyDatabases(a.value)).toBe('unsupported');
    const b = deps({ indexedDB: () => ({}) as IDBFactory });
    await cleanupLegacyDatabases(b.value);
    expect(await cleanupLegacyDatabases(b.value)).toBe('unsupported');
  });

  it('a throw inside the locked section is a failure, not a busy lock', async () => {
    const d = deps({
      closeStores: async () => {
        throw new Error('close threw');
      },
    });
    await cleanupLegacyDatabases(d.value); // first sight: starts the clock
    expect(await cleanupLegacyDatabases(d.value)).toBe('failed');
  });

  it('a peer restarting the clock during the final re-check stops the delete', async () => {
    let lists = 0;
    const d = deps({
      listKeys: async () => {
        lists += 1;
        if (lists === 3) for (const [k] of clockOf(d.s)) d.s.map.set(k, '999999'); // the peer restarts the clock
        return [];
      },
    });
    await cleanupLegacyDatabases(d.value); // first sight: lists once, stamps the clock
    expect(await cleanupLegacyDatabases(d.value)).toBe('too-young'); // lists twice (the third listing is the final re-check)
    expect(d.log).not.toContain('close');
  });

  it('leftovers found by this launch restart the clock even when another launch holds the cleanup lock', async () => {
    const s = store();
    const busy = deps({
      storage: s.storage,
      report: { ...CLEAN, discovered: 2 },
      liveness: { ...liveness([]), tryExclusive: async () => false },
    });
    expect(await cleanupLegacyDatabases(busy.value)).toBe('lock-busy');
    expect(clockOf(s)).toHaveLength(1);
  });

  it('the lock being busy, or its request failing, reports lock-busy and deletes nothing', async () => {
    const busy = deps({ liveness: { ...liveness([]), tryExclusive: async () => false } });
    expect(await cleanupLegacyDatabases(busy.value)).toBe('lock-busy');
    const broken = deps({
      liveness: {
        ...liveness([]),
        tryExclusive: async () => {
          throw new Error('locks broke');
        },
      },
    });
    expect(await cleanupLegacyDatabases(broken.value)).toBe('lock-busy');
  });

  it('stops at the first database that does not delete, and a later one is untouched', async () => {
    const { value, log } = deps();
    await cleanupLegacyDatabases(value);
    const blocked = {
      deleteDatabase: (name: string) => {
        log.push(`delete ${name}`);
        const request = {} as IDBOpenDBRequest;
        queueMicrotask(() => (request.onblocked as () => void)());
        return request;
      },
    } as unknown as IDBFactory;
    expect(await cleanupLegacyDatabases({ ...value, indexedDB: () => blocked })).toBe('blocked');
    expect(log.filter((l) => l.startsWith('delete'))).toEqual(['delete db-a']);
  });

  it('a clock a throwing storage cannot read or write never counts as old', async () => {
    const angry = {
      length: 0,
      key: () => null,
      getItem: () => {
        throw new Error('x');
      },
      setItem: () => {
        throw new Error('x');
      },
      removeItem: () => {
        throw new Error('x');
      },
    };
    const { value } = deps({ storage: angry });
    expect(await cleanupLegacyDatabases(value)).toBe('too-young');
    expect(await cleanupLegacyDatabases(value)).toBe('too-young');
  });

  it('with no marker leg there is no journal to read or sweep', async () => {
    const { value, s } = deps({ journalNamespace: undefined });
    s.map.set(`${NS}:p:x/1`, `${Date.now()}|{}`);
    await cleanupLegacyDatabases(value);
    expect(await cleanupLegacyDatabases(value)).toBe('deleted');
    expect(s.map.has(`${NS}:p:x/1`)).toBe(true);
  });
});
