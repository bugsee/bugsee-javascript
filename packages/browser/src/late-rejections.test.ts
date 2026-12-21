import { describe, expect, it } from 'vitest';
import { bufferEarlyWindowErrors } from './early-errors';
import { createLateRejections } from './late-rejections';

function fakeWindow() {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const win = {
    addEventListener(type: string, listener: (event: Event) => void) {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type: string, listener: (event: Event) => void) {
      listeners.get(type)?.delete(listener);
    },
  };
  const emit = (type: string, event: unknown) => {
    for (const l of listeners.get(type) ?? []) {
      l(event as Event);
    }
  };
  return { win, emit };
}

const ev = (promise: unknown) => ({ promise }) as unknown as Event;

function withEarlyCatch(...caught: unknown[]) {
  const w = fakeWindow();
  const early = bufferEarlyWindowErrors(w.win);
  for (const p of caught) {
    w.emit('rejectionhandled', { promise: p });
  }
  const late = createLateRejections(
    w.win,
    early,
    () => {},
    () => 0,
  );
  return late as NonNullable<typeof late>;
}

describe('createLateRejections: the early-catch set', () => {
  it('drops a replayed rejection the page caught before start, until the replay is done', () => {
    const p = Promise.resolve();
    const late = withEarlyCatch(p);
    late.start();
    expect(late.shouldReplay(ev(p))).toBe(false);
    expect(late.shouldReplay(ev(Promise.resolve()))).toBe(true);
    late.replayDone();
    expect(late.shouldReplay(ev(p))).toBe(true); // forgotten: only the replay reads it
  });

  it('forgets the early catches on stop', () => {
    const p = Promise.resolve();
    const late = withEarlyCatch(p);
    late.start();
    expect(late.shouldReplay(ev(p))).toBe(false);
    late.stop();
    expect(late.shouldReplay(ev(p))).toBe(true);
  });

  it('ignores a non-object promise on either side and keeps the valid ones', () => {
    const p = Promise.resolve();
    const late = withEarlyCatch(undefined, null, 5, 'x', p);
    late.start();
    expect(late.shouldReplay(ev(p))).toBe(false);
    for (const odd of [undefined, null, 5, 'x']) {
      expect(late.shouldReplay(ev(odd))).toBe(true);
    }
  });

  it('replays a rejection whose promise getter throws', () => {
    const late = withEarlyCatch();
    late.start();
    const hostile = {
      get promise(): never {
        throw new Error('hostile');
      },
    } as unknown as Event;
    expect(late.shouldReplay(hostile)).toBe(true);
  });
});
