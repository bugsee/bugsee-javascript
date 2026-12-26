import { describe, expect, it, vi } from 'vitest';
import { createFrameSink, FRAME_SINK_RING } from './frame-sink';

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
