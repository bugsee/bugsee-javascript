import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createObscuringChannel } from './obscuring-channel';
import { FAIL_CLOSED_FOCUSED_AREA } from './obscuring-source';
import { SIGNAL_LIFETIME_MS as L } from './secure-signal';

const el = (top: number) => ({
  getBoundingClientRect: () => ({ top, left: top + 1, bottom: top + 2, right: top + 3 }),
});

function target() {
  const listeners = new Map<string, Set<(e?: unknown) => void>>();
  return {
    addEventListener: (type: string, l: (e?: unknown) => void) => {
      (listeners.get(type) ?? listeners.set(type, new Set()).get(type))?.add(l);
    },
    removeEventListener: (type: string, l: (e?: unknown) => void) => listeners.get(type)?.delete(l),
    count: (type: string) => listeners.get(type)?.size ?? 0,
    fire: (type: string, e?: unknown) => {
      for (const l of [...(listeners.get(type) ?? [])]) l(e);
    },
  };
}

interface Posted {
  s: number;
  ts: number;
  mono: number;
  o: number;
  p: unknown[];
}

function setup(options: { skipWhileSignalled?: boolean } = { skipWhileSignalled: true }) {
  const fields = [el(10)];
  let broken = false;
  let queries = 0;
  const doc = {
    ...target(),
    body: {},
    querySelectorAll: (selector: string) => {
      queries += 1;
      if (broken) throw new Error('query');
      return selector === '.bugsee-hide' ? fields : [];
    },
  };
  const win = { ...target(), scrollX: 0, scrollY: 0 };
  const posted: Posted[] = [];
  let failing = false;
  let failOnce = false;
  let observed: ((records?: unknown[]) => void) | undefined;
  class Observer {
    constructor(callback: (records: unknown[]) => void) {
      observed = () => callback([]);
    }
    observe() {}
    disconnect() {}
  }
  let seq = 0;
  const channel = createObscuringChannel({
    ...options,
    bridge: {
      available: true,
      post: (raw: string) => {
        if (failing) throw new Error('sink');
        if (failOnce) {
          failOnce = false;
          throw new Error('sink');
        }
        posted.push(JSON.parse(raw) as Posted);
      },
    },
    document: doc,
    window: win as never,
    seq: () => seq++,
    mutationObserver: Observer as never,
    wallNow: () => Date.now(),
  });
  vi.advanceTimersByTime(0); // the page's first timer ran
  return {
    channel,
    doc,
    win,
    posted,
    /** Add a field and let the change gate see it. */
    change: () => {
      fields.push(el(100 + fields.length * 10));
      observed?.();
      vi.advanceTimersByTime(20);
    },
    pull: () => JSON.parse(channel.snapshot()) as unknown[],
    queries: () => queries,
    breakPage: () => {
      broken = true;
      observed?.();
      vi.advanceTimersByTime(20);
    },
    repairPage: () => {
      broken = false;
    },
    failNextPost: () => {
      failOnce = true;
    },
    failSink: (on: boolean) => {
      failing = on;
    },
  };
}

describe('secure messages as signals', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 10_000 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('posts every change where the page runs no timer (a sandboxed page without scripts)', () => {
    vi.stubGlobal('setTimeout', () => 7);
    const t = setup();
    t.channel.start();
    for (let i = 0; i < 3; i += 1) t.doc.fire('focus');
    expect(t.posted).toHaveLength(4);
    vi.unstubAllGlobals();
  });

  it('signals the first list, even an empty one', () => {
    const { channel, posted } = setup();
    channel.start();
    expect(posted).toHaveLength(1);
    expect(posted[0]?.p).toHaveLength(1);
  });

  it('a new report after the mark ran out signals, when nothing was skipped', () => {
    const t = setup();
    t.channel.start();
    vi.advanceTimersByTime(L);
    expect(t.posted).toHaveLength(1);
    t.change();
    expect(t.posted).toHaveLength(2);
  });

  it('without the option posts the areas of every change', () => {
    const { channel, posted, change } = setup({});
    channel.start();
    change();
    change();
    expect(posted.map((m) => m.p.length)).toEqual([1, 2, 3]);
  });

  it('a change while a signal is out sends nothing, and the pull answers with it', () => {
    const { channel, posted, change, pull } = setup();
    channel.start();
    change();
    change();
    expect(posted).toHaveLength(1);
    expect(pull()).toHaveLength(3);
  });

  it('a change right after a pull signals', () => {
    const { channel, posted, change, pull } = setup();
    channel.start();
    pull();
    change();
    expect(posted).toHaveLength(2);
    change();
    expect(posted).toHaveLength(2);
  });

  it('the mark is cleared when snapshot() is entered: a change during the collection signals', () => {
    const t = setup();
    t.channel.start();
    const real = t.doc.querySelectorAll;
    t.doc.querySelectorAll = (selector: string) => {
      t.doc.querySelectorAll = real;
      t.change();
      return real(selector);
    };
    t.pull();
    expect(t.posted).toHaveLength(2);
  });

  it('a pull that never comes: three more signals with doubling waits, then the next change signals at once', () => {
    const t = setup();
    t.channel.start();
    t.change(); // skipped
    const sentAt: number[] = [];
    let seen = t.posted.length;
    for (let ms = 20; ms <= 60_000; ms += 10) {
      vi.advanceTimersByTime(10);
      if (t.posted.length !== seen) {
        seen = t.posted.length;
        sentAt.push(ms + 10);
      }
    }
    expect(sentAt).toEqual([L, 3 * L, 7 * L]);
    t.change();
    expect(t.posted).toHaveLength(5);
    t.change(); // skipped, with a fresh round behind it
    vi.advanceTimersByTime(L);
    expect(t.posted).toHaveLength(6);
  });

  it('a pull that answers with the skipped change ends the re-signals', () => {
    const { channel, posted, change, pull } = setup();
    channel.start();
    change();
    expect(pull()).toHaveLength(2); // e.g. native's own pull at the end of a load
    vi.advanceTimersByTime(60_000);
    expect(posted).toHaveLength(1);
  });

  it('a failure during a skipped burst reaches native at once and leaves no mark', () => {
    const t = setup();
    t.channel.start();
    t.change(); // skipped
    t.breakPage();
    expect(t.posted).toHaveLength(2);
    t.repairPage();
    t.change(); // the failure left no mark: the repaired page is told at once
    expect(t.posted).toHaveLength(3);
  });

  it('a pull that answers fail-closed clears the mark', () => {
    const t = setup();
    t.channel.start();
    const real = t.doc.querySelectorAll;
    t.doc.querySelectorAll = () => {
      throw new Error('query');
    };
    expect(t.pull()).toEqual([FAIL_CLOSED_FOCUSED_AREA]);
    t.doc.querySelectorAll = real;
    t.change();
    expect(t.posted).toHaveLength(2);
  });

  it('a throwing sink leaves no mark: the next change signals', () => {
    const t = setup();
    t.failSink(true);
    t.channel.start();
    expect(t.posted).toHaveLength(0);
    t.failSink(false);
    t.change();
    expect(t.posted).toHaveLength(1);
  });

  it('the whole-frame post after a failed one leaves no mark', () => {
    const t = setup();
    t.failNextPost();
    t.channel.start();
    expect(t.posted).toHaveLength(1);
    expect(t.posted[0]?.p).toEqual([
      expect.objectContaining({ type: 'hidden', right: 10_000_000 }),
    ]);
    t.change();
    expect(t.posted).toHaveLength(2);
  });

  it('the `snapshot` command (emit) always signals and leaves no mark', () => {
    const t = setup();
    t.channel.start();
    t.channel.emit();
    expect(t.posted).toHaveLength(2);
    t.change();
    expect(t.posted).toHaveLength(3);
  });

  it('a page calling snapshot() all the time only adds signals', () => {
    const t = setup();
    t.channel.start();
    for (let i = 0; i < 5; i += 1) {
      t.pull();
      t.change();
    }
    expect(t.posted).toHaveLength(6);
  });

  it('fifty changes in one go: one signal and no composing after it', () => {
    const t = setup();
    t.channel.start();
    for (let i = 0; i < 50; i += 1) t.doc.fire('focus');
    expect(t.posted).toHaveLength(1);
  });

  it('signals again on a restore from the back/forward cache, for a trusted persisted pageshow only', () => {
    const t = setup();
    t.channel.start();
    t.win.fire('pageshow', { persisted: false });
    t.win.fire('pageshow', { persisted: true, isTrusted: false });
    expect(t.posted).toHaveLength(1);
    t.win.fire('pageshow', { persisted: true });
    expect(t.posted).toHaveLength(2);
    t.channel.stop();
    expect(t.win.count('pageshow')).toBe(0);
    t.win.fire('pageshow', { persisted: true });
    expect(t.posted).toHaveLength(2);
  });

  it('stop() ends a pending re-signal', () => {
    const t = setup();
    t.channel.start();
    t.change();
    t.channel.stop();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(t.posted).toHaveLength(1);
  });
});
