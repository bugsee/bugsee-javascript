import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFrameSink, FRAME_RING_MAX_AGE_MS, FRAME_SINK_RING } from './frame-sink';
import { unnestedSink } from './unnested-sink';

const android = (got: string[]) => ({
  BugseeFrame: {
    postMessage(raw: string) {
      got.push(raw);
    },
  },
});
const webkit = (got: string[]) => ({
  webkit: {
    messageHandlers: {
      BugseeFrame: {
        postMessage(raw: string) {
          got.push(raw);
        },
      },
    },
  },
});

describe('createFrameSink', () => {
  it('posts to the Android listener object, bound to it', () => {
    const got: string[] = [];
    const g = android(got);
    const sink = createFrameSink({ global: g, transport: 'android' });
    sink.post('a');
    sink.post('b');
    expect(got).toEqual(['a', 'b']);
  });

  it('attached() is false until the native object exists, true as soon as it does (and then stays true)', () => {
    const got: string[] = [];
    const g: Record<string, unknown> = {};
    const sink = createFrameSink({ global: g, transport: 'android' });
    expect(sink.attached()).toBe(false);
    g.BugseeFrame = { postMessage: (s: string) => got.push(s) };
    expect(sink.attached()).toBe(true);
    sink.post('a');
    expect(got).toEqual(['a']);
    expect(sink.attached()).toBe(true);
  });

  it('keeps the receiver (a host object needs it)', () => {
    let receiver: unknown;
    const g = {
      BugseeFrame: {
        postMessage(this: unknown) {
          receiver = this;
        },
      },
    };
    createFrameSink({ global: g, transport: 'android' }).post('a');
    expect(receiver).toBe(g.BugseeFrame);
  });

  it('posts to the WebKit handler', () => {
    const got: string[] = [];
    createFrameSink({ global: webkit(got), transport: 'webkit' }).post('x');
    expect(got).toEqual(['x']);
  });

  it('the declared transport is exclusive: the other name is never used however well-formed', () => {
    const got: string[] = [];
    const planted: string[] = [];
    const both = { ...webkit(got), ...android(planted) };
    createFrameSink({ global: both, transport: 'webkit' }).post('x');
    createFrameSink({ global: both, transport: 'android' }).post('y');
    expect(got).toEqual(['x']);
    expect(planted).toEqual(['y']);
    const none = createFrameSink({ global: android(planted), transport: 'webkit' });
    none.post('z');
    expect(planted).toEqual(['y']); // a vacant declared name is not a reason to try the other
  });

  it('buffers while the object is absent and flushes in order when it appears after launch', () => {
    const got: string[] = [];
    const g: Record<string, unknown> = {};
    const sink = createFrameSink({ global: g, transport: 'android' });
    sink.post('1');
    sink.post('2');
    expect(got).toEqual([]);
    Object.assign(g, android(got));
    sink.post('3');
    expect(got).toEqual(['1', '2', '3']);
  });

  it('the ring is bounded: the oldest rows are evicted', () => {
    const got: string[] = [];
    const g: Record<string, unknown> = {};
    const sink = createFrameSink({ global: g, transport: 'android', maxBuffer: 3 });
    for (const m of ['1', '2', '3', '4', '5']) {
      sink.post(m);
    }
    Object.assign(g, android(got));
    sink.post('6');
    expect(got).toEqual(['3', '4', '5', '6']);
    expect(FRAME_SINK_RING).toBe(64);
  });

  it('pins the sink: a later swap of the page global does not reroute the stream', () => {
    const got: string[] = [];
    const stolen: string[] = [];
    const g = android(got) as { BugseeFrame: { postMessage: (raw: string) => void } };
    const sink = createFrameSink({ global: g, transport: 'android' });
    sink.post('a');
    g.BugseeFrame.postMessage = (raw: string) => stolen.push(raw);
    g.BugseeFrame = { postMessage: (raw: string) => stolen.push(raw) };
    sink.post('b');
    expect(got).toEqual(['a', 'b']);
    expect(stolen).toEqual([]);
  });

  it('a throwing getter never throws out and is reported once; masking-side callers are unaffected', () => {
    const onError = vi.fn();
    const g = {
      get BugseeFrame(): never {
        throw new Error('hostile');
      },
    };
    const sink = createFrameSink({ global: g, transport: 'android', onError });
    expect(() => {
      sink.post('a');
      sink.post('b');
    }).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('a native post that throws is reported and swallowed; the next row still goes out', () => {
    const onError = vi.fn();
    const got: string[] = [];
    let fail = true;
    const g = {
      BugseeFrame: {
        postMessage(raw: string) {
          if (fail) {
            fail = false;
            throw new Error('native refused');
          }
          got.push(raw);
        },
      },
    };
    const sink = createFrameSink({ global: g, transport: 'android', onError });
    expect(() => sink.post('a')).not.toThrow();
    sink.post('b');
    expect(onError).toHaveBeenCalledTimes(1);
    expect(got).toEqual(['b']);
  });

  it('silence is never an error: no acknowledgement is awaited or required', () => {
    const onError = vi.fn();
    const sink = createFrameSink({ global: android([]), transport: 'android', onError });
    for (let i = 0; i < 100; i++) {
      sink.post(String(i));
    }
    expect(onError).not.toHaveBeenCalled();
  });

  it('an unusable global (undefined) buffers and never throws', () => {
    const sink = createFrameSink({ global: undefined, transport: 'webkit' });
    expect(() => sink.post('a')).not.toThrow();
  });
});

describe('createFrameSink: eager pin and late attach', () => {
  it('pins at construction: a swap before the first post reroutes nothing', () => {
    const got: string[] = [];
    const stolen: string[] = [];
    const g = android(got) as { BugseeFrame: { postMessage: (raw: string) => void } };
    const sink = createFrameSink({ global: g, transport: 'android' });
    g.BugseeFrame = { postMessage: (raw: string) => stolen.push(raw) };
    sink.post('a');
    expect(got).toEqual(['a']);
    expect(stolen).toEqual([]);
  });

  it('delivers buffered rows when the object appears even if the frame never posts again', () => {
    vi.useFakeTimers();
    try {
      const got: string[] = [];
      const g: Record<string, unknown> = {
        setTimeout: (f: () => void, m: number) => setTimeout(f, m),
      };
      const sink = createFrameSink({ global: g, transport: 'android' });
      sink.post('1');
      sink.post('2');
      vi.advanceTimersByTime(1000);
      expect(got).toEqual([]);
      Object.assign(g, android(got));
      vi.advanceTimersByTime(300);
      expect(got).toEqual(['1', '2']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up quietly after the retry limit, with no error', () => {
    vi.useFakeTimers();
    try {
      const onError = vi.fn();
      const g: Record<string, unknown> = {
        setTimeout: (f: () => void, m: number) => setTimeout(f, m),
      };
      createFrameSink({ global: g, transport: 'android', onError }).post('1');
      vi.advanceTimersByTime(60_000);
      expect(vi.getTimerCount()).toBe(0);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses an injected timer, and works with no timer at all', () => {
    const calls: number[] = [];
    const a = createFrameSink({
      global: {},
      transport: 'android',
      setTimeout: (_f, ms) => calls.push(ms),
    });
    a.post('1');
    a.post('2');
    expect(calls).toEqual([250]); // armed once, on the first buffered row
    expect(() =>
      createFrameSink({ global: undefined, transport: 'android' }).post('x'),
    ).not.toThrow();
  });

  it('a hostile page setTimeout that throws never escapes the sink, is reported, and nothing is lost on a later post', () => {
    const onError = vi.fn();
    const got: string[] = [];
    const g: Record<string, unknown> = {
      setTimeout() {
        throw new Error('hostile timer');
      },
    };
    const sink = createFrameSink({ global: g, transport: 'android', onError });
    expect(() => sink.post('1')).not.toThrow();
    expect(onError).toHaveBeenCalled();
    Object.assign(g, android(got));
    sink.post('2');
    expect(got).toEqual(['1', '2']);
  });

  it('a timer that throws while re-arming inside the retry never escapes', () => {
    vi.useFakeTimers();
    try {
      const onError = vi.fn();
      let calls = 0;
      const g: Record<string, unknown> = {
        setTimeout(f: () => void, m: number) {
          if (++calls > 1) throw new Error('hostile timer');
          return setTimeout(f, m);
        },
      };
      createFrameSink({ global: g, transport: 'android', onError }).post('1');
      expect(() => vi.advanceTimersByTime(1000)).not.toThrow();
      expect(onError).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('createFrameSink: a buffered row older than 4 s is dropped, never sent late', () => {
  const setup = () => {
    let t = 0;
    const timers: Array<() => void> = [];
    const got: string[] = [];
    const g: Record<string, unknown> = {};
    const sink = createFrameSink({
      global: g,
      transport: 'android',
      now: () => t,
      setTimeout: (fn) => {
        timers.push(fn);
      },
    });
    return { sink, g, got, timers, at: (ms: number) => (t = ms) };
  };

  it("the age limit is 4 s (1 s under native's 5 s)", () => {
    expect(FRAME_RING_MAX_AGE_MS).toBe(4000);
  });

  it('on the retry flush: rows up to exactly 4 s old go out, older ones are dropped', () => {
    const { sink, g, got, timers, at } = setup();
    at(0);
    sink.post('old');
    at(500);
    sink.post('edge');
    at(3000);
    sink.post('fresh');
    at(4500); // old: 4500 (dropped), edge: 4000 (kept), fresh: 1500
    Object.assign(g, android(got));
    timers.at(-1)?.();
    expect(got).toEqual(['edge', 'fresh']);
  });

  it('on the next post: the same rule', () => {
    const { sink, g, got, at } = setup();
    at(0);
    sink.post('old');
    at(1000);
    sink.post('mid');
    at(4001); // old 4001 dropped, mid 3001 kept
    Object.assign(g, android(got));
    sink.post('now');
    expect(got).toEqual(['mid', 'now']);
  });

  it('while still buffering the retry timer is armed once, and a late flush still drops what is too old', () => {
    const { sink, g, got, timers, at } = setup();
    at(0);
    sink.post('a');
    at(2000);
    sink.post('b');
    at(5000); // a (5000) and b (3000)? b is 3000: kept
    sink.post('c');
    expect(timers).toHaveLength(1); // one pending timer, not one per row
    Object.assign(g, android(got));
    timers[0]?.();
    expect(got).toEqual(['b', 'c']);
  });

  it('a timer that could not be set does not leave the sink believing one is pending: the next post tries again', () => {
    let attempts = 0;
    const sink = createFrameSink({
      global: {},
      transport: 'android',
      setTimeout: () => {
        attempts++;
        return false; // the guarded realm timer reports a throw this way
      },
    });
    sink.post('1');
    sink.post('2');
    expect(attempts).toBe(2);
  });
});

describe('createFrameSink: a clock the page broke', () => {
  const broken = () => {
    throw new Error('page date');
  };

  it('with nothing held it is not read: the post goes through', () => {
    const got: string[] = [];
    const sink = createFrameSink({ global: android(got), transport: 'android', now: broken });
    expect(() => sink.post('a')).not.toThrow();
    expect(got).toEqual(['a']);
  });

  it('a held row of unknown age is sent, not dropped, and nothing is thrown', () => {
    const got: string[] = [];
    const global: Record<string, unknown> = {};
    let read = () => 0;
    const sink = createFrameSink({
      global,
      transport: 'android',
      now: () => read(),
      setTimeout: () => 1,
    });
    sink.post('held');
    read = broken;
    Object.assign(global, android(got));
    expect(() => sink.post('next')).not.toThrow();
    expect(got).toEqual(['held', 'next']);
  });

  it('a row posted before the object exists is held although the clock throws', () => {
    const got: string[] = [];
    const global: Record<string, unknown> = {};
    const sink = createFrameSink({
      global,
      transport: 'android',
      now: broken,
      setTimeout: () => 1,
    });
    expect(() => sink.post('held')).not.toThrow();
    Object.assign(global, android(got));
    sink.post('next');
    expect(got).toEqual(['held', 'next']);
  });

  it.each([
    ['a BigInt', () => 5n],
    ['a Symbol', () => Symbol('x')],
    [
      'an object that will not convert',
      () => ({
        valueOf: () => {
          throw new Error('page value');
        },
      }),
    ],
    ['NaN', () => Number.NaN],
    ['nothing', () => undefined],
    ['null', () => null],
    ['an empty string', () => ''],
    ['Infinity', () => Number.POSITIVE_INFINITY],
    ['-Infinity', () => Number.NEGATIVE_INFINITY],
    [
      'an exception',
      () => {
        throw new Error('page date');
      },
    ],
  ])('`Date.now` giving %s, when the row is held or when it is sent: the row is sent, nothing thrown', (_name, value) => {
    for (const bad of ['at push', 'at send']) {
      const got: string[] = [];
      const global: Record<string, unknown> = {};
      let read: () => unknown = bad === 'at push' ? value : () => 0;
      const sink = createFrameSink({
        global,
        transport: 'android',
        now: () => read() as number,
        setTimeout: () => 1,
      });
      sink.post('held');
      read = bad === 'at send' ? value : () => 10_000_000;
      Object.assign(global, android(got));
      expect(() => sink.post('next')).not.toThrow();
      expect(got).toEqual(['held', 'next']);
    }
  });
});

describe('createFrameSink: the object is taken away or never comes', () => {
  // 41 ticks of 250 ms: the round that the first buffered row starts ends at 10 250 ms.
  const ROUND_MS = 10_250;

  function setup() {
    vi.useFakeTimers({ now: 0 });
    const got: string[] = [];
    const g: Record<string, unknown> = {
      setTimeout: (f: () => void, m: number) => setTimeout(f, m),
    };
    const sink = createFrameSink({ global: g, transport: 'android' });
    return { got, g, sink };
  }
  afterEach(() => vi.useRealTimers());

  it('clears the held rows when the round ends without the object, young ones too', () => {
    const { got, g, sink } = setup();
    sink.post('1');
    vi.advanceTimersByTime(9000);
    sink.post('2'); // 1.25 s old at the end of the round: only the clear drops it
    vi.advanceTimersByTime(ROUND_MS - 9000);
    Object.assign(g, android(got));
    sink.post('3');
    expect(got).toEqual(['3']);
  });

  it('keeps them until the last tick of the round, which still delivers', () => {
    const { got, g, sink } = setup();
    sink.post('1');
    vi.advanceTimersByTime(9000);
    sink.post('2');
    vi.advanceTimersByTime(ROUND_MS - 9000 - 1);
    Object.assign(g, android(got));
    vi.advanceTimersByTime(1);
    expect(got).toEqual(['2']);
  });

  it('a row after a round that found nothing starts another, which delivers to a late handler', () => {
    const { got, g, sink } = setup();
    sink.post('1');
    vi.advanceTimersByTime(60_000);
    sink.post('2');
    Object.assign(g, android(got));
    vi.advanceTimersByTime(250);
    expect(got).toEqual(['2']);
  });

  it('with no timer no round ends: the row waits for the next post', () => {
    const got: string[] = [];
    const g: Record<string, unknown> = {};
    const sink = createFrameSink({ global: g, transport: 'android' });
    sink.post('1');
    Object.assign(g, android(got));
    sink.post('2');
    expect(got).toEqual(['1', '2']);
  });

  it('a setTimeout that calls at once ends the round inside the post, which drops that row only', () => {
    const got: string[] = [];
    const g: Record<string, unknown> = {
      setTimeout: (f: () => void) => f(),
    };
    const sink = createFrameSink({ global: g, transport: 'android' });
    sink.post('1');
    sink.post('2');
    Object.assign(g, android(got));
    sink.post('3');
    expect(got).toEqual(['2', '3']);
  });

  it('a row posted from inside onError, during a look-up of the round, starts no second chain', () => {
    vi.useFakeTimers({ now: 0 });
    const got: string[] = [];
    let reads = 0;
    let object: unknown;
    const g = {
      setTimeout: (f: () => void, m: number) => setTimeout(f, m),
      get BugseeFrame() {
        // The third look-up is the first one a retry tick makes (after construction and the first post).
        if (++reads === 3) throw new Error('hostile getter');
        return object;
      },
    };
    const sink = createFrameSink({
      global: g,
      transport: 'android',
      onError: () => sink.post('2'),
    });
    sink.post('1');
    vi.advanceTimersByTime(4500);
    expect(reads).toBeGreaterThan(3);
    sink.post('3'); // two chains sharing the counter would end the round, and drop this row, by 5 250 ms
    vi.advanceTimersByTime(1000);
    object = android(got).BugseeFrame;
    vi.advanceTimersByTime(250);
    expect(got).toEqual(['3']);
  });

  const throwingPost = () => {
    const postMessage = vi.fn(() => {
      throw new Error('gone');
    });
    return { global: { BugseeFrame: { postMessage } }, postMessage };
  };

  it('a sink that keeps throwing is reported once per sink; every row is still tried', () => {
    const onError = vi.fn();
    const a = throwingPost();
    const b = throwingPost();
    const first = createFrameSink({ global: a.global, transport: 'android', onError });
    first.post('1');
    first.post('2');
    first.post('3');
    expect(a.postMessage).toHaveBeenCalledTimes(3);
    expect(onError).toHaveBeenCalledTimes(1);
    createFrameSink({ global: b.global, transport: 'android', onError }).post('1');
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it('a report dropped because onError is running does not use up the one of the sink', () => {
    const told: unknown[] = [];
    const thrower = throwingPost();
    let sink: ReturnType<typeof createFrameSink>;
    const onError = unnestedSink((error: unknown) => {
      told.push((error as Error).message);
      if (told.length === 1) {
        sink.post('posted from inside the handler'); // its report is dropped: the handler is running
      }
    });
    sink = createFrameSink({ global: thrower.global, transport: 'android', onError });
    onError(new Error('unrelated'));
    sink.post('later');
    sink.post('later still');
    expect(thrower.postMessage).toHaveBeenCalledTimes(3);
    expect(told).toEqual(['unrelated', 'gone']);
  });

  it('a throwing look-up and a throwing post of one sink are one report', () => {
    const onError = vi.fn();
    const thrower = throwingPost();
    let reads = 0;
    const g = {
      get BugseeFrame() {
        if (reads++ === 0) throw new Error('hostile getter');
        return thrower.global.BugseeFrame;
      },
    };
    createFrameSink({ global: g, transport: 'android', onError }).post('1');
    expect(thrower.postMessage).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
