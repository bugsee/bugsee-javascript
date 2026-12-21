import { describe, expect, it } from 'vitest';
import { bufferEarlyWindowErrors, hasZoneJs, MAX_EARLY_EVENTS } from './early-errors';

function fakeWin() {
  const listeners = new Map<string, Set<(e: Event) => void>>();
  return {
    win: {
      addEventListener: (t: string, l: (e: Event) => void) => {
        const set = listeners.get(t) ?? new Set();
        set.add(l);
        listeners.set(t, set);
      },
      removeEventListener: (t: string, l: (e: Event) => void) => {
        listeners.get(t)?.delete(l);
      },
    },
    emit: (t: string, e: unknown) => {
      for (const l of [...(listeners.get(t) ?? [])]) l(e as Event);
    },
    count: (t: string) => listeners.get(t)?.size ?? 0,
  };
}

describe('bufferEarlyWindowErrors', () => {
  it('holds events per type, oldest first, and hands each type over once', () => {
    const w = fakeWin();
    const buffer = bufferEarlyWindowErrors(w.win);
    w.emit('error', 'e1');
    w.emit('unhandledrejection', 'r1');
    w.emit('error', 'e2');
    expect(buffer.take('error')).toEqual(['e1', 'e2']);
    expect(buffer.take('error')).toEqual([]);
    expect(buffer.take('unhandledrejection')).toEqual(['r1']);
  });

  it('holds rejectionhandled too (a rejection the page caught before the providers started)', () => {
    const w = fakeWin();
    const buffer = bufferEarlyWindowErrors(w.win);
    w.emit('rejectionhandled', 'h1');
    expect(buffer.take('rejectionhandled')).toEqual(['h1']);
    expect(buffer.take('rejectionhandled')).toEqual([]);
    buffer.release();
    expect(w.count('rejectionhandled')).toBe(0);
  });

  it('registers no rejectionhandled listener on a zone.js page, and still buffers the rest', () => {
    const w = fakeWin();
    (w.win as unknown as { Zone: object }).Zone = function Zone() {};
    const buffer = bufferEarlyWindowErrors(w.win);
    expect(w.count('rejectionhandled')).toBe(0);
    expect(w.count('error')).toBe(1);
    expect(w.count('unhandledrejection')).toBe(1);
    buffer.release();
  });

  it('bounds what it holds per type, keeping the first events', () => {
    const w = fakeWin();
    const buffer = bufferEarlyWindowErrors(w.win);
    for (let i = 0; i < MAX_EARLY_EVENTS + 5; i++) w.emit('error', i);
    const taken = buffer.take('error');
    expect(taken).toHaveLength(MAX_EARLY_EVENTS);
    expect(taken[0]).toBe(0);
    expect(taken.at(-1)).toBe(MAX_EARLY_EVENTS - 1);
  });

  it('release removes both listeners, drops the backlog, and is idempotent', () => {
    const w = fakeWin();
    const buffer = bufferEarlyWindowErrors(w.win);
    w.emit('error', 'e');
    expect(w.count('error')).toBe(1);
    expect(w.count('unhandledrejection')).toBe(1);
    buffer.release();
    buffer.release();
    expect(w.count('error')).toBe(0);
    expect(w.count('unhandledrejection')).toBe(0);
    expect(buffer.take('error')).toEqual([]);
  });

  it('is inert on a missing or listener-less window', () => {
    for (const win of [undefined, {}]) {
      const buffer = bufferEarlyWindowErrors(win);
      expect(buffer.take('error')).toEqual([]);
      expect(() => buffer.release()).not.toThrow();
    }
  });

  it('never throws out of a window whose listener surface throws', () => {
    const win = {
      addEventListener: () => {
        throw new Error('no');
      },
      removeEventListener: () => {
        throw new Error('no');
      },
    };
    const buffer = bufferEarlyWindowErrors(win);
    expect(buffer.take('error')).toEqual([]);
    expect(() => buffer.release()).not.toThrow();

    // add works, remove throws: release still completes
    const w = fakeWin();
    const half = bufferEarlyWindowErrors({
      addEventListener: w.win.addEventListener,
      removeEventListener: () => {
        throw new Error('no');
      },
    });
    expect(() => half.release()).not.toThrow();
  });

  it('never throws when merely reading the window throws', () => {
    const win = new Proxy(
      {},
      {
        get() {
          throw new Error('SecurityError');
        },
      },
    );
    const buffer = bufferEarlyWindowErrors(win);
    expect(buffer.take('error')).toEqual([]);
    expect(() => buffer.release()).not.toThrow();
  });
});

describe('hasZoneJs', () => {
  it('is true only where a Zone global is present', () => {
    expect(hasZoneJs({ Zone: function Zone() {} })).toBe(true);
    expect(hasZoneJs({})).toBe(false);
    expect(hasZoneJs({ Zone: {} })).toBe(false); // a named element is not zone.js
    expect(hasZoneJs(undefined)).toBe(false);
  });

  it('is false for a window whose property read throws', () => {
    const hostile = {
      get Zone(): unknown {
        throw new Error('cross-origin');
      },
    };
    expect(hasZoneJs(hostile)).toBe(false);
  });
});
