import { describe, expect, it, vi } from 'vitest';
import {
  createFrameList,
  FRAME_LIST_MAX_ROWS,
  FRAME_LIST_MAX_UNITS,
  type ListRow,
} from './frame-list';
import { encode, frameMessage } from './protocol';

const FRAME = '9f3c1a0b7d2e44a1';

interface Harness {
  sent: string[];
  timers: Array<{ fn: () => void; ms: number }>;
  listeners: Map<string, Set<() => void>>;
  options: Map<string, unknown>;
  global: Record<string, unknown>;
  sink: { post(raw: string): void; attached(): boolean };
  clock: { at: number };
  doc: { visibilityState: string };
  emit(type: string): void;
  fire(index?: number): void;
  errors: unknown[];
  attachedFlag: { on: boolean };
}

const harness = (): Harness => {
  const sent: string[] = [];
  const timers: Harness['timers'] = [];
  const listeners: Harness['listeners'] = new Map();
  const options: Harness['options'] = new Map();
  const errors: unknown[] = [];
  const doc = { visibilityState: 'visible' };
  const attachedFlag = { on: true };
  const global: Record<string, unknown> = {
    document: doc,
    setTimeout(fn: () => void, ms: number) {
      timers.push({ fn, ms });
      return timers.length;
    },
    addEventListener(type: string, fn: () => void, capture: unknown) {
      options.set(type, capture);
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
  };
  return {
    sent,
    timers,
    listeners,
    options,
    global,
    errors,
    doc,
    attachedFlag,
    clock: { at: 1000 },
    sink: { post: (raw) => void sent.push(raw), attached: () => attachedFlag.on },
    emit(type) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn();
    },
    fire(index = timers.length - 1) {
      timers[index]?.fn();
    },
  };
};

interface Row {
  ends?: boolean;
  urgent?: boolean;
  text: string;
  pair: ListRow;
}

const create = (h: Harness, windowMs = 50) => {
  const list = createFrameList(
    h.global,
    windowMs,
    h.sink,
    FRAME,
    1_700_000_000_000,
    () => h.clock.at,
    (e) => h.errors.push(e),
  );
  return {
    add: (first: Row, second?: Row) =>
      list.add(
        first.ends === true || second?.ends === true,
        first.urgent === true || second?.urgent === true,
        first.pair,
        second?.pair,
      ),
    stop: () => list.stop(),
  };
};

const row = (s: number, over: { ends?: boolean; urgent?: boolean; size?: number } = {}): Row => {
  const { size, ...rest } = over;
  const message = frameMessage({
    frameId: FRAME,
    seq: s,
    timestamp: 1_700_000_000_100 + s,
    mono: 100 + s,
    timeOrigin: 1_700_000_000_000,
    payload: size === undefined ? `{"n":${s}}` : `"${'x'.repeat(size)}"`,
    redacted: true,
  });
  const text = encode(message);
  return { text, pair: [message, text], ...rest };
};
const kinds = (h: Harness) => h.sent.map((raw) => (JSON.parse(raw) as { k: string }).k);
const seqs = (raw: string): number[] => {
  const m = JSON.parse(raw) as { s?: number; e?: Array<{ s: number }> };
  return m.e !== undefined ? m.e.map((e) => e.s) : [m.s as number];
};
/** The characters one listed row takes. */
const listed = (size: number): number =>
  `{"s":0,"ts":1700000000100,"mono":100,"red":true,"p":"${'x'.repeat(size)}"}`.length;
const sizeFor = (units: number): number => units - listed(0);

describe('createFrameList: holding', () => {
  it('holds rows for the window and sends one `frames`: shared members once, `at` at send, the rows in order', () => {
    const h = harness();
    const list = create(h);
    list.add(row(0));
    h.clock.at = 1010;
    list.add(row(1));
    expect(h.sent).toEqual([]);
    expect(h.timers.map((t) => t.ms)).toEqual([50]);
    h.clock.at = 1049.5;
    h.fire();
    expect(h.sent).toEqual([
      '{"b":2,"k":"frames","f":"9f3c1a0b7d2e44a1","t":"network","o":1700000000000,"at":1049.5,"e":[' +
        '{"s":0,"ts":1700000000100,"mono":100,"red":true,"p":{"n":0}},' +
        '{"s":1,"ts":1700000000101,"mono":101,"red":true,"p":{"n":1}}]}',
    ]);
  });

  it('a row held alone still goes as a one-element `frames` (it carries `at`)', () => {
    const h = harness();
    const list = create(h);
    list.add(row(3));
    h.fire();
    expect(kinds(h)).toEqual(['frames']);
    expect(seqs(h.sent[0] as string)).toEqual([3]);
  });

  it('`end` is true, before `e`, when some row ends a request; absent otherwise, and it does not carry over', () => {
    const h = harness();
    const list = create(h);
    list.add(row(0));
    list.add(row(1, { ends: true }));
    h.fire();
    expect(h.sent[0]).toContain(',"at":1000,"end":true,"e":[');
    list.add(row(2));
    h.fire();
    expect(h.sent[1]).not.toContain('"end"');
  });

  it('a `toJSON` the page puts on `Object.prototype` changes nothing', () => {
    const h = harness();
    const list = create(h);
    const proto = Object.prototype as unknown as { toJSON?: () => unknown };
    proto.toJSON = () => 'planted';
    try {
      list.add(row(0));
      h.fire();
    } finally {
      delete proto.toJSON;
    }
    expect(h.sent[0]).toMatch(/^\{"b":2,"k":"frames",.*"e":\[\{"s":0,/);
  });

  it('`end` covers either row of a pair, and stays for rows added after it', () => {
    const h = harness();
    const list = create(h);
    list.add(row(0), row(1, { ends: true }));
    list.add(row(2));
    h.fire();
    expect(h.sent[0]).toContain('"end":true');
  });

  it('starts one timer per list, again for the next', () => {
    const h = harness();
    const list = create(h);
    list.add(row(0));
    list.add(row(1));
    expect(h.timers).toHaveLength(1);
    h.fire();
    list.add(row(2));
    expect(h.timers).toHaveLength(2);
  });

  it('an urgent row (an error, an HTTP error) sends the list at once, itself included', () => {
    const h = harness();
    const list = create(h);
    list.add(row(0));
    list.add(row(1, { urgent: true }));
    expect(h.sent).toHaveLength(1);
    expect(seqs(h.sent[0] as string)).toEqual([0, 1]);
    list.add(row(2, { urgent: true }));
    expect(seqs(h.sent[1] as string)).toEqual([2]);
    expect(kinds(h)).toEqual(['frames', 'frames']);
  });

  it('an urgent row of a pair sends both', () => {
    const h = harness();
    const list = create(h);
    list.add(row(0), row(1, { urgent: true }));
    expect(seqs(h.sent[0] as string)).toEqual([0, 1]);
  });
});

describe('createFrameList: the limits of one message', () => {
  it('64 rows: the 65th starts the next list, with a timer of its own', () => {
    const h = harness();
    const list = create(h);
    expect(FRAME_LIST_MAX_ROWS).toBe(64);
    for (let s = 0; s < 64; s += 1) list.add(row(s));
    expect(h.sent).toEqual([]);
    list.add(row(64));
    expect(seqs(h.sent[0] as string)).toHaveLength(64);
    expect(h.timers).toHaveLength(2);
    h.fire(0); // the timer of the list already sent: it must not cut the new one short
    expect(h.sent).toHaveLength(1);
    h.fire(1);
    expect(seqs(h.sent[1] as string)).toEqual([64]);
  });

  it('200,000 units of rows fit exactly, commas counted; one more starts the next list', () => {
    expect(FRAME_LIST_MAX_UNITS).toBe(200_000);
    const fits = harness();
    const a = create(fits);
    a.add(row(0, { size: sizeFor(100_000) }));
    a.add(row(0, { size: sizeFor(99_999) }));
    expect(fits.sent).toEqual([]);
    fits.fire();
    const sent = fits.sent[0] as string;
    expect(sent.slice(sent.indexOf('"e":[') + 5, -2)).toHaveLength(200_000);
    const over = harness();
    const b = create(over);
    b.add(row(0, { size: sizeFor(100_000) }));
    b.add(row(1, { size: sizeFor(100_000) }));
    expect(seqs(over.sent[0] as string)).toEqual([0]);
  });

  it('the units start again with each list', () => {
    const h = harness();
    const list = create(h);
    list.add(row(0, { size: sizeFor(150_000) }));
    h.fire();
    list.add(row(1, { size: sizeFor(150_000) }));
    list.add(row(2, { size: sizeFor(49_999) }));
    expect(h.sent).toHaveLength(1);
  });

  it('a row longer than the limit goes alone as a plain `frame`, after what was held', () => {
    const h = harness();
    const list = create(h);
    list.add(row(0));
    const big = row(1, { size: sizeFor(200_001) });
    list.add(big);
    expect(kinds(h)).toEqual(['frames', 'frame']);
    expect(h.sent[1]).toBe(big.text);
    list.add(row(2, { size: sizeFor(200_000) }));
    expect(h.sent).toHaveLength(2);
  });

  it('a pair is never split: it moves whole to the next list', () => {
    const h = harness();
    const list = create(h);
    for (let s = 0; s < 63; s += 1) list.add(row(s));
    list.add(row(63), row(64));
    expect(seqs(h.sent[0] as string)).toHaveLength(63);
    h.fire();
    expect(seqs(h.sent[1] as string)).toEqual([63, 64]);
  });

  it('a pair longer than the limit goes as two plain `frame` messages, together', () => {
    const h = harness();
    const list = create(h);
    const a = row(0, { size: sizeFor(150_000) });
    const b = row(1, { size: sizeFor(150_000) });
    list.add(a, b);
    expect(h.sent).toEqual([a.text, b.text]);
  });
});

describe('createFrameList: rows that are not held', () => {
  const plain = (h: Harness, ...rows: Row[]) => expect(h.sent).toEqual(rows.map((r) => r.text));

  it('until the sink is attached: row by row, as today (the sink holds them in its own ring)', () => {
    const h = harness();
    h.attachedFlag.on = false;
    const list = create(h);
    const rows = [row(0), row(1), row(2)];
    list.add(rows[0] as Row);
    list.add(rows[1] as Row, rows[2]);
    plain(h, ...rows);
    expect(h.timers).toEqual([]);
  });

  it('while the document is hidden, after sending what was held', () => {
    const h = harness();
    const list = create(h);
    list.add(row(0));
    h.doc.visibilityState = 'hidden';
    const later = row(1);
    list.add(later);
    expect(kinds(h)).toEqual(['frames', 'frame']);
    expect(h.sent[1]).toBe(later.text);
  });

  it('a document that cannot be read does not stop listing', () => {
    const h = harness();
    Object.defineProperty(h.global, 'document', {
      get() {
        throw new Error('no document');
      },
    });
    const list = create(h);
    list.add(row(0));
    h.fire();
    expect(kinds(h)).toEqual(['frames']);
  });

  it('with `setTimeout` absent', () => {
    const h = harness();
    h.global.setTimeout = undefined;
    const list = create(h);
    const r = row(0);
    list.add(r);
    plain(h, r);
    expect(h.errors).toEqual([]);
  });

  it('with a `setTimeout` that is not a function: nothing stays held, reported once', () => {
    const h = harness();
    h.global.setTimeout = 5;
    const list = create(h);
    list.add(row(0));
    expect(h.sent.map(seqs)).toEqual([[0]]);
    list.add(row(1));
    expect(h.sent.map(seqs)).toEqual([[0], [1]]);
    expect(kinds(h)).toEqual(['frames', 'frame']);
    expect(h.errors).toHaveLength(1);
  });

  it('with a `setTimeout` that throws, or a getter that does: sent at once, reported once', () => {
    for (const broken of ['call', 'getter']) {
      const h = harness();
      if (broken === 'call') {
        h.global.setTimeout = () => {
          throw new Error('no timers');
        };
      } else {
        Object.defineProperty(h.global, 'setTimeout', {
          get() {
            throw new Error('no timers');
          },
        });
      }
      const list = create(h);
      list.add(row(0));
      expect(h.sent.map(seqs)).toEqual([[0]]);
      // a failing call is found out by the row already listed; a throwing getter is known from the start
      const first = broken === 'call' ? 'frames' : 'frame';
      expect(kinds(h)).toEqual([first]);
      list.add(row(1));
      expect(kinds(h)).toEqual([first, 'frame']);
      expect(h.sent).toHaveLength(2);
      expect(seqs(h.sent[1] as string)).toEqual([1]);
      expect(h.errors).toHaveLength(1);
    }
  });
});

describe('createFrameList: a page that replaces its timers', () => {
  it('keeps the `setTimeout` it saw at start', () => {
    const h = harness();
    const list = create(h);
    const swallowed = vi.fn();
    h.global.setTimeout = swallowed;
    list.add(row(0));
    expect(swallowed).not.toHaveBeenCalled();
    expect(h.timers).toHaveLength(1);
  });

  it('a timer that never fires (replaced before start): the next row after the window sends the overdue list', () => {
    const h = harness();
    h.global.setTimeout = () => 1;
    const list = create(h);
    list.add(row(0));
    h.clock.at = 1049;
    list.add(row(1));
    expect(h.sent).toEqual([]);
    h.clock.at = 1050;
    list.add(row(2));
    expect(seqs(h.sent[0] as string)).toEqual([0, 1]);
    h.clock.at = 1100;
    list.add(row(3));
    expect(seqs(h.sent[1] as string)).toEqual([2]);
  });

  it('a timer that fires from inside the call sends, and leaves nothing behind', () => {
    const h = harness();
    h.global.setTimeout = (fn: () => void) => fn();
    const list = create(h);
    list.add(row(0));
    list.add(row(1));
    expect(h.sent.map(seqs)).toEqual([[0], [1]]);
  });

  it('a row added from inside a send waits for the next list', () => {
    const h = harness();
    const list = create(h);
    const post = h.sink.post;
    let again = true;
    h.sink.post = (raw) => {
      post(raw);
      if (again) {
        again = false;
        list.add(row(1));
      }
    };
    list.add(row(0));
    h.fire();
    expect(h.sent.map(seqs)).toEqual([[0]]);
    h.fire();
    expect(h.sent.map(seqs)).toEqual([[0], [1]]);
  });
});

describe('createFrameList: a clock the page broke after rows were held', () => {
  it.each([
    [
      'throws',
      (): number => {
        throw new Error('page clock');
      },
    ],
    ['gives no number', (): number => Number.NaN],
    ['gives a BigInt', (): number => 5n as unknown as number],
    ['gives nothing', (): number => undefined as unknown as number],
  ])('one that %s: the list still leaves, `at` taken from its last row, nothing thrown', (_name, broken) => {
    const h = harness();
    let read = (): number => h.clock.at;
    const list = createFrameList(h.global, 50, h.sink, FRAME, 1_700_000_000_000, () => read());
    list.add(false, false, row(0).pair);
    list.add(false, false, row(1).pair, row(2).pair);
    read = broken;
    expect(() => h.fire()).not.toThrow();
    expect(seqs(h.sent[0] as string)).toEqual([0, 1, 2]);
    expect(JSON.parse(h.sent[0] as string).at).toBe(102);
  });

  it('a single row: `at` is its own `mono`', () => {
    const h = harness();
    let read = (): number => h.clock.at;
    const list = createFrameList(h.global, 50, h.sink, FRAME, 1_700_000_000_000, () => read());
    list.add(false, false, row(7).pair);
    read = () => Number.POSITIVE_INFINITY;
    h.emit('pagehide');
    expect(JSON.parse(h.sent[0] as string).at).toBe(107);
  });
});

describe('createFrameList: a clock that stops giving numbers while rows are still added', () => {
  it('`at` stays the newest usable `mono`', () => {
    const h = harness();
    let read = (): number => h.clock.at;
    const list = createFrameList(h.global, 50, h.sink, FRAME, 1_700_000_000_000, () => read());
    list.add(false, false, row(0).pair);
    read = () => Number.NaN;
    const [message, text] = row(1).pair;
    list.add(false, false, [{ ...message, mono: Number.NaN }, text]);
    h.fire();
    expect(h.sent.map(seqs)).toEqual([[0], [1]]);
    expect(JSON.parse(h.sent[1] as string).at).toBe(100);
  });
});

describe('createFrameList: a clock that fails while a row is added', () => {
  const broken: Array<[string, () => number]> = [
    [
      'throws',
      (): number => {
        throw new Error('page clock');
      },
    ],
    ['gives no number', (): number => Number.NaN],
    ['gives a BigInt', (): number => 5n as unknown as number],
    ['gives nothing', (): number => undefined as unknown as number],
    ['has gone back', (): number => 10],
    ['gives -Infinity', (): number => Number.NEGATIVE_INFINITY],
  ];
  const listWith = (h: Harness, read: () => number) =>
    createFrameList(h.global, 50, h.sink, FRAME, 1_700_000_000_000, read);

  it.each(
    broken,
  )('one that %s when a list opens: the row is kept and has a timer', (_name, bad) => {
    const h = harness();
    const list = listWith(h, bad);
    expect(() => list.add(false, false, row(0).pair)).not.toThrow();
    expect(h.timers.length).toBe(1);
    h.fire();
    expect(h.sent.map(seqs)).toEqual([[0]]);
  });

  it.each(
    broken,
  )('one that %s when a list opens: with the timer swallowed, the next row sends it', (_name, bad) => {
    const h = harness();
    let read = bad;
    const list = listWith(h, () => read());
    list.add(false, false, row(0).pair);
    read = () => h.clock.at;
    list.add(false, false, row(1).pair);
    expect(h.sent.map(seqs)).toEqual([[0]]);
    h.fire();
    expect(h.sent.map(seqs)).toEqual([[0], [1]]);
  });

  it.each(
    broken,
  )('one that %s when the age of the held rows is asked: they go at once, the new row is kept', (_name, bad) => {
    const h = harness();
    let read = (): number => h.clock.at;
    const list = listWith(h, () => read());
    list.add(false, false, row(0).pair);
    read = bad;
    expect(() => list.add(false, false, row(1).pair)).not.toThrow();
    expect(h.sent.map(seqs)).toEqual([[0]]);
    expect(h.timers.length).toBe(2);
    h.fire();
    expect(h.sent.map(seqs)).toEqual([[0], [1]]);
  });
});

describe('createFrameList: page lifecycle', () => {
  it('listens at the capture phase', () => {
    const h = harness();
    create(h);
    expect([...h.options]).toEqual([
      ['pagehide', true],
      ['pageshow', true],
      ['visibilitychange', true],
    ]);
  });

  it('pagehide sends the list and rows after it go at once; pageshow (back from the bfcache) lists again', () => {
    const h = harness();
    const list = create(h);
    list.add(row(0));
    h.emit('pagehide');
    expect(h.sent.map(seqs)).toEqual([[0]]);
    const gone = row(1);
    list.add(gone);
    expect(h.sent[1]).toBe(gone.text);
    h.emit('pageshow');
    list.add(row(2));
    list.add(row(3));
    expect(h.sent).toHaveLength(2);
    h.fire();
    expect(seqs(h.sent[2] as string)).toEqual([2, 3]);
  });

  it('becoming hidden sends the list; becoming visible does not', () => {
    const h = harness();
    const list = create(h);
    list.add(row(0));
    h.emit('visibilitychange');
    expect(h.sent).toEqual([]);
    h.doc.visibilityState = 'hidden';
    h.emit('visibilitychange');
    expect(h.sent.map(seqs)).toEqual([[0]]);
  });

  it('stop sends the list and later rows go at once', () => {
    const h = harness();
    const list = create(h);
    list.add(row(0));
    list.stop();
    expect(h.sent.map(seqs)).toEqual([[0]]);
    const late = row(1);
    list.add(late);
    expect(h.sent[1]).toBe(late.text);
    list.stop();
    expect(h.sent).toHaveLength(2);
  });

  it('a global with no listeners, or ones that throw, still lists', () => {
    for (const add of [
      undefined,
      () => {
        throw new Error('no events');
      },
    ]) {
      const h = harness();
      h.global.addEventListener = add;
      const list = create(h);
      list.add(row(0));
      expect(() => list.stop()).not.toThrow();
      expect(h.sent.map(seqs)).toEqual([[0]]);
    }
  });
});
