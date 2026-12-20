import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createLateRejectionRegistry,
  LATE_REJECTION_MAX_ENTRIES,
  LATE_REJECTION_TTL_MS,
} from './late-rejection-registry';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('createLateRejectionRegistry', () => {
  it('turns a handled, registered promise into one breadcrumb carrying the delay', () => {
    let t = 1000;
    const reg = createLateRejectionRegistry(() => t);
    const p = Promise.resolve();
    reg.register(p);
    t = 1500;
    expect(reg.handled(p)).toEqual({
      type: 'error',
      category: 'unhandledrejection.handled',
      message: 'A rejection that had been flagged unhandled was handled late',
      level: 'info',
      data: { delayMs: 500 },
    });
  });

  it('tells each promise once', () => {
    const reg = createLateRejectionRegistry(() => 0);
    const p = {};
    reg.register(p);
    expect(reg.handled(p)).toBeDefined();
    expect(reg.handled(p)).toBeUndefined();
  });

  it('knows nothing of an unregistered promise or a non-object', () => {
    const reg = createLateRejectionRegistry(() => 0);
    expect(reg.handled({})).toBeUndefined();
    expect(reg.handled(undefined)).toBeUndefined();
    expect(reg.handled('x')).toBeUndefined();
    reg.register('x');
    reg.register(null);
    expect(reg.handled('x')).toBeUndefined();
  });

  it('accepts a function-valued key', () => {
    const reg = createLateRejectionRegistry(() => 0);
    const f = () => undefined;
    reg.register(f);
    expect(reg.handled(f)).toBeDefined();
  });

  it('expires: a handler attached after the window is not told', () => {
    let t = 0;
    const reg = createLateRejectionRegistry(() => t);
    const p = {};
    reg.register(p);
    t = LATE_REJECTION_TTL_MS + 1;
    expect(reg.handled(p)).toBeUndefined();
  });

  it('still tells at exactly the window edge', () => {
    let t = 0;
    const reg = createLateRejectionRegistry(() => t);
    const p = {};
    reg.register(p);
    t = LATE_REJECTION_TTL_MS;
    expect(reg.handled(p)).toBeDefined();
  });

  it('does not tell a handler that arrives after the window, even when others registered since', () => {
    let t = 0;
    const reg = createLateRejectionRegistry(() => t, 100, 10);
    const old = {};
    reg.register(old);
    t = 50;
    const mid = {};
    reg.register(mid);
    t = 120; // `old` (age 120) is out, `mid` (age 70) is in
    reg.register({});
    t = 130;
    expect(reg.handled(old)).toBeUndefined();
    expect(reg.handled(mid)).toBeDefined();
  });

  it('is bounded in size: the oldest goes first', () => {
    const reg = createLateRejectionRegistry(() => 0, 1000, 2);
    const a = {};
    const b = {};
    const c = {};
    reg.register(a);
    reg.register(b);
    reg.register(c);
    expect(reg.handled(a)).toBeUndefined();
    expect(reg.handled(b)).toBeDefined();
    expect(reg.handled(c)).toBeDefined();
  });

  it('defaults to 60 s and 50 remembered rejections', () => {
    expect(LATE_REJECTION_TTL_MS).toBe(60_000);
    expect(LATE_REJECTION_MAX_ENTRIES).toBe(50);
    const reg = createLateRejectionRegistry(() => 0);
    const all = Array.from({ length: LATE_REJECTION_MAX_ENTRIES }, () => ({}));
    for (const p of all) reg.register(p);
    expect(reg.handled(all[0])).toBeDefined(); // all 50 are kept
    expect(reg.handled(all[LATE_REJECTION_MAX_ENTRIES - 1])).toBeDefined();
  });

  it('evicts the oldest once 51 are waiting', () => {
    const reg = createLateRejectionRegistry(() => 0);
    const all = Array.from({ length: LATE_REJECTION_MAX_ENTRIES + 1 }, () => ({}));
    for (const p of all) reg.register(p);
    expect(reg.handled(all[0])).toBeUndefined();
    expect(reg.handled(all[1])).toBeDefined();
  });

  it('forgets everything on clear', () => {
    const reg = createLateRejectionRegistry(() => 0);
    const p = {};
    reg.register(p);
    reg.clear();
    expect(reg.handled(p)).toBeUndefined();
  });

  it('a collected promise frees its place: a live one is not evicted for it', () => {
    let collected = true;
    vi.stubGlobal(
      'WeakRef',
      class {
        readonly #target: object;
        constructor(target: object) {
          this.#target = target;
        }
        deref() {
          return collected ? undefined : this.#target;
        }
      },
    );
    const reg = createLateRejectionRegistry(() => 0, 1000, 1);
    reg.register({}); // "collected" at the next prune
    collected = false;
    const live = {};
    reg.register(live);
    expect(reg.handled(live)).toBeDefined();
  });

  it('counts only promises still waiting for a handler toward the size bound', () => {
    const reg = createLateRejectionRegistry(() => 0, 1000, 2);
    const first = {};
    reg.register(first);
    for (let i = 0; i < 10; i++) {
      const p = {};
      reg.register(p);
      reg.handled(p);
    }
    expect(reg.handled(first)).toBeDefined();
  });

  it('does not report a negative delay when the clock went backwards', () => {
    let t = 1000;
    const reg = createLateRejectionRegistry(() => t);
    const p = {};
    reg.register(p);
    t = 400;
    expect(reg.handled(p)?.data).toEqual({ delayMs: 0 });
  });

  it('keeps the first registration of a promise: a repeat must not let one eviction drop the live entry', () => {
    const reg = createLateRejectionRegistry(() => 0, 1000, 2);
    const a = {};
    const b = {};
    reg.register(a);
    reg.register(a);
    reg.register(b);
    expect(reg.handled(a)).toBeDefined();
    expect(reg.handled(b)).toBeDefined();
  });

  it('without WeakRef still remembers (weakly) and expires by time', () => {
    vi.stubGlobal('WeakRef', undefined);
    let t = 0;
    const reg = createLateRejectionRegistry(() => t, 100);
    const p = {};
    const q = {};
    reg.register(p);
    reg.register(q);
    expect(reg.handled(p)).toBeDefined();
    t = 101;
    expect(reg.handled(q)).toBeUndefined();
  });
});
