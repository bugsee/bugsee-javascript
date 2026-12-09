import { describe, expect, it } from 'vitest';
import { buildCrashJson, type CrashJson } from './crash';
import { strippedCrash, wireCrash } from './crash-wire';

/** A real crash with a cause, frame locals and source context: what the SDK builds, plus the content a strip must drop. */
function fullCrash(): CrashJson {
  const crash = buildCrashJson(
    new Error('SECRET-REASON', { cause: new TypeError('SECRET-CAUSE') }),
    { handled: true },
  );
  const frame = crash.exception.frames[0];
  if (frame === undefined) throw new Error('no frame');
  frame.variables = { password: 'SECRET-LOCAL' };
  frame.context = { line: 'const token = "SECRET-SOURCE";' };
  crash.exception.domain = 'SECRET-DOMAIN';
  return crash;
}

const told = (): { texts: string[]; tell: (text: string) => void } => {
  const texts: string[] = [];
  return { texts, tell: (text) => texts.push(text) };
};

describe('strippedCrash', () => {
  it('keeps the names and the frames of every link and drops every reason, local, source line and domain', () => {
    const full = fullCrash();
    const stripped = strippedCrash(full);
    const text = JSON.stringify(stripped);
    for (const secret of [
      'SECRET-REASON',
      'SECRET-CAUSE',
      'SECRET-LOCAL',
      'SECRET-SOURCE',
      'SECRET-DOMAIN',
    ])
      expect(text).not.toContain(secret);
    expect(stripped?.exception_type).toBe('error');
    expect(stripped?.ndkCrash).toBe(false);
    expect(stripped?.handled).toBe(true);
    expect(stripped?.exception.name).toBe('Error');
    expect(stripped?.exception.cause?.name).toBe('TypeError');
    // The frames are the structural fields of the full report's, one for one: the grouping location is the same.
    const structural = (frames: CrashJson['exception']['frames']) =>
      frames.map(({ trace, user, data, debug_id, hidden, origin }) => ({
        trace,
        user,
        ...(data !== undefined ? { data } : {}),
        ...(debug_id !== undefined ? { debug_id } : {}),
        ...(hidden !== undefined ? { hidden } : {}),
        ...(origin !== undefined ? { origin } : {}),
      }));
    expect(stripped?.exception.frames).toEqual(structural(full.exception.frames));
    expect(stripped?.exception.cause?.frames).toEqual(
      structural(full.exception.cause?.frames ?? []),
    );
    expect(stripped?.exception.frames.length).toBeGreaterThan(0);
  });

  it("keeps a frame's hidden flag, debug id, call origin and typed data, and leaves out what is not of its type", () => {
    const stripped = strippedCrash({
      exception: {
        name: 'E',
        frames: [
          {
            trace: 'at a (x.js:1:2)',
            user: true,
            hidden: true,
            debug_id: 'd-1',
            origin: 'call',
            data: { source: 'x.js', member: 'a', line: 1, column: 2, extra: 'SECRET' },
          },
          { trace: 'at b', user: 'yes', hidden: 'no', debug_id: 5, origin: 'thrown', data: 'x' },
          { trace: 'at c', data: { source: 5, member: null, line: '1', column: {} } },
          { trace: 7 },
          'at d',
          null,
        ],
      },
    });
    expect(stripped?.exception.frames).toEqual([
      {
        trace: 'at a (x.js:1:2)',
        user: true,
        hidden: true,
        debug_id: 'd-1',
        origin: 'call',
        data: { source: 'x.js', member: 'a', line: 1, column: 2 },
      },
      { trace: 'at b', user: false },
      { trace: 'at c', user: false, data: {} },
    ]);
  });

  it('keeps a display-only cause and the suppressed links, stripped the same way', () => {
    const stripped = strippedCrash({
      handled: 'yes',
      exception: {
        name: 'Outer',
        reason: 'SECRET',
        frames: [],
        cause: { name: 'Shown', reason: 'SECRET', frames: [], display_only: true },
        suppressed: [{ name: 'S', reason: 'SECRET', frames: [{ trace: 'at s', user: true }] }, 'x'],
      },
    });
    expect(stripped).toEqual({
      exception_type: 'error',
      ndkCrash: false,
      handled: false,
      exception: {
        name: 'Outer',
        frames: [],
        cause: { name: 'Shown', frames: [], display_only: true },
        suppressed: [{ name: 'S', frames: [{ trace: 'at s', user: true }] }],
      },
    });
  });

  it('is undefined for what is not a JavaScript crash with an exception', () => {
    expect(strippedCrash(undefined)).toBeUndefined();
    expect(strippedCrash('crash')).toBeUndefined();
    expect(strippedCrash([])).toBeUndefined();
    expect(strippedCrash({ exception: 'x' })).toBeUndefined();
    expect(
      strippedCrash({ exception_type: 'native', minidumpFile: 'a.dmp', exception: { name: 'E' } }),
    ).toBeUndefined();
    expect(strippedCrash({ ndkCrash: true, exception: { name: 'E' } })).toBeUndefined();
  });

  it('sends a name that is not a string as "Error", and bounds a cause chain', () => {
    let link: Record<string, unknown> = { name: 'Last', frames: [] };
    for (let i = 0; i < 100; i += 1) link = { name: `L${i}`, frames: [], cause: link };
    const stripped = strippedCrash({ exception: { name: 5, frames: 'x', cause: link } });
    expect(stripped?.exception.name).toBe('Error');
    expect(stripped?.exception.frames).toEqual([]);
    let depth = 0;
    for (let at = stripped?.exception.cause; at !== undefined; at = at.cause) depth += 1;
    expect(depth).toBe(63); // the exception itself is the 64th link
  });

  it('never throws on a crash whose fields cannot be read, and bounds its frames', () => {
    const hostile = new Proxy(
      {},
      {
        get: () => {
          throw new Error('trap');
        },
      },
    );
    expect(strippedCrash(hostile)).toBeUndefined();
    const exception = {
      name: 'E',
      get frames(): unknown {
        throw new Error('getter');
      },
    };
    expect(strippedCrash({ exception })?.exception).toEqual({ name: 'E', frames: [] });
    const many = Array.from({ length: 5000 }, (_, i) => ({ trace: `at f${i}`, user: true }));
    expect(
      strippedCrash({ exception: { name: 'E', frames: many } })?.exception.frames,
    ).toHaveLength(256);
    // the frames are looked for in the first 1024 entries only: a million non-frames are not walked
    const sparse = [
      ...Array.from({ length: 1023 }, () => 0),
      { trace: 'at kept' },
      { trace: 'at not' },
    ];
    expect(strippedCrash({ exception: { name: 'E', frames: sparse } })?.exception.frames).toEqual([
      { trace: 'at kept', user: false },
    ]);
  });

  it('keeps 64 links IN ALL, each object once (a shared link, a cycle)', () => {
    const e: Record<string, unknown> = { name: 'E', frames: [{ trace: 'at f' }] };
    e.cause = e;
    e.suppressed = [e, e];
    expect(strippedCrash({ exception: e })?.exception).toEqual({
      name: 'E',
      frames: [{ trace: 'at f', user: false }],
      suppressed: [],
    });
    // a DAG: every level holds the next twice; only the first visit of each link is kept
    let link: Record<string, unknown> = { name: 'L0', frames: [] };
    for (let i = 1; i < 100; i += 1)
      link = { name: `L${i}`, frames: [], cause: link, suppressed: [link, link] };
    const count = (x: { cause?: unknown; suppressed?: unknown[] } | undefined): number =>
      x === undefined
        ? 0
        : 1 +
          count(x.cause as never) +
          (x.suppressed ?? []).reduce<number>((n, s) => n + count(s as never), 0);
    expect(count(strippedCrash({ exception: link })?.exception as never)).toBe(64);
    // fresh links on every read are not "seen": the TOTAL still ends the walk
    const fresh = (n: number): object => ({
      name: `F${n}`,
      frames: [],
      get cause() {
        return fresh(n + 1);
      },
      get suppressed() {
        return [fresh(n + 1), fresh(n + 1)];
      },
    });
    expect(count(strippedCrash({ exception: fresh(0) })?.exception as never)).toBe(64);
    // a suppressed list of a million entries is walked only while the budget lasts
    const wide = {
      name: 'W',
      frames: [],
      suppressed: Array.from({ length: 1_000_000 }, () => ({ name: 'S', frames: [] })),
    };
    expect(
      (strippedCrash({ exception: wide })?.exception as { suppressed?: unknown[] }).suppressed,
    ).toHaveLength(63);
    // ...and the entries past the budget are not even READ: the loop ends with it
    let reads = 0;
    const counted = new Proxy(wide.suppressed, {
      get: (target, key) => {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads += 1;
        return target[key as never];
      },
    });
    strippedCrash({ exception: { ...wide, suppressed: counted } });
    expect(reads).toBe(63);
  });
});

describe('wireCrash', () => {
  it('is a JSON copy of a crash that already fits, telling nothing', () => {
    const crash = fullCrash();
    const { texts, tell } = told();
    const wire = wireCrash(crash, tell);
    expect(wire).toEqual(JSON.parse(JSON.stringify(crash)));
    expect(wire).not.toBe(crash);
    expect(texts).toEqual([]);
  });

  it('keeps a frame field of its type and leaves out a list where an object belongs', () => {
    const { texts, tell } = told();
    const wire = wireCrash(
      {
        exception_type: 'error',
        exception: {
          name: 'E',
          frames: [{ trace: 'at a', hidden: true, variables: ['x'], context: { a: 1 } }],
        },
      },
      tell,
    );
    expect((wire?.exception as { frames: unknown[] }).frames).toEqual([
      { trace: 'at a', hidden: true, context: { a: 1 } },
    ]);
    expect(texts).toEqual([
      'Report crash does not fit crash.json, parts left out: exception.frames[0].variables',
    ]);
  });

  it('is undefined, silently, for what is not an object (assembly tells that one itself)', () => {
    const { texts, tell } = told();
    for (const value of [undefined, null, 'x', 5, [], true])
      expect(wireCrash(value, tell)).toBeUndefined();
    expect(texts).toEqual([]);
  });

  it.each([
    [
      'a cycle',
      () => {
        const crash = fullCrash() as unknown as Record<string, unknown>;
        crash.fiber = crash;
        return crash;
      },
    ],
    ['a BigInt', () => ({ ...fullCrash(), big: BigInt(1) })],
    [
      'a throwing toJSON',
      () => ({
        ...fullCrash(),
        part: {
          toJSON: () => {
            throw new Error('tj');
          },
        },
      }),
    ],
    [
      'a throwing getter',
      () =>
        Object.defineProperty({ ...fullCrash() }, 'g', {
          enumerable: true,
          get: () => {
            throw new Error('g');
          },
        }),
    ],
  ])('sends a crash with %s STRIPPED to its names and frames, told once', (_name, make) => {
    const crash = make();
    const { texts, tell } = told();
    const wire = wireCrash(crash, tell);
    expect(wire).toEqual(strippedCrash(crash));
    expect(JSON.stringify(wire)).not.toContain('SECRET');
    expect(texts).toHaveLength(1);
    expect(texts[0]).toMatch(
      /^Report crash cannot be serialised \(.+\): sent stripped to its exception names and frames$/,
    );
  });

  it('names what was thrown by its first line, or as an unknown error when even that cannot be read', () => {
    const { texts, tell } = told();
    wireCrash(
      {
        exception: { name: 'E' },
        part: {
          toJSON: () => {
            throw 'plain\nsecond line';
          },
        },
      },
      tell,
    );
    wireCrash(
      {
        exception: { name: 'E' },
        part: {
          toJSON: () => {
            throw Object.create(null);
          },
        },
      },
      tell,
    );
    expect(texts).toEqual([
      'Report crash cannot be serialised (plain): sent stripped to its exception names and frames',
      'Report crash cannot be serialised (unknown error): sent stripped to its exception names and frames',
    ]);
  });

  // Round 21: the thrown value's message is read through the one guarded, bounded helper (`messageText`).
  it('names a thrown Error whose message getter throws as an unknown error, and bounds a huge message', () => {
    const { texts, tell } = told();
    const evil = Object.create(Error.prototype, {
      message: {
        get() {
          throw new Error('inner');
        },
      },
    });
    const throwing = (value: unknown) => ({
      exception: { name: 'E' },
      part: {
        toJSON: () => {
          throw value;
        },
      },
    });
    expect(() => wireCrash(throwing(evil), tell)).not.toThrow();
    wireCrash(throwing(new Error('x'.repeat(5_000_000))), tell);
    expect(texts[0]).toBe(
      'Report crash cannot be serialised (unknown error): sent stripped to its exception names and frames',
    );
    expect(texts[1]?.length).toBeLessThan(1024 + 100);
    expect(texts[1]).toContain('… [truncated]');
  });

  it('does not send an unserialisable crash it cannot strip, told once', () => {
    const crash: Record<string, unknown> = { exception_type: 'native', minidumpFile: 'a.dmp' };
    crash.self = crash;
    const { texts, tell } = told();
    expect(wireCrash(crash, tell)).toBeUndefined();
    expect(texts).toEqual([
      expect.stringMatching(/^Report crash cannot be serialised \(.+\): not sent$/),
    ]);
  });

  it('does not send a crash that serialises to something other than an object', () => {
    const { texts, tell } = told();
    expect(wireCrash({ toJSON: () => 'x' }, tell)).toBeUndefined();
    expect(wireCrash({ toJSON: () => undefined }, tell)).toBeUndefined();
    expect(texts).toEqual([
      'Report crash is not an object once serialised: not sent',
      'Report crash is not an object once serialised: not sent',
    ]);
  });

  it('passes a native crash through untouched', () => {
    const { texts, tell } = told();
    const native = {
      exception_type: 'native',
      ndkCrash: true,
      minidumpFile: 'a.dmp',
      exception: 'x',
    };
    expect(wireCrash(native, tell)).toEqual(native);
    expect(wireCrash({ ndkCrash: true, minidumpFile: 'b.dmp' }, tell)).toEqual({
      ndkCrash: true,
      minidumpFile: 'b.dmp',
    });
    expect(texts).toEqual([]);
  });

  it.each([
    ['a string', '[REDACTED]'],
    ['null', null],
    ['absent', undefined],
    ['a list', []],
  ])('does not send a JavaScript crash whose exception is %s', (_name, exception) => {
    const { texts, tell } = told();
    expect(wireCrash({ exception_type: 'error', exception }, tell)).toBeUndefined();
    expect(texts).toEqual(["Report crash's exception is not an object: not sent"]);
  });

  // Round 15 (C10): a NULL name is not a string either (the worker formats it into the title); an ABSENT name stays absent.
  it('sends a null name as "Error", told; leaves an absent name absent, untold', () => {
    const nulled = told();
    const wire = wireCrash(
      { exception_type: 'error', exception: { name: null, frames: [] } },
      nulled.tell,
    );
    expect(wire).toEqual({ exception_type: 'error', exception: { name: 'Error', frames: [] } });
    expect(nulled.texts).toHaveLength(1);
    expect(nulled.texts[0]).toContain('exception.name (sent as "Error")');
    const linked = told();
    expect(
      wireCrash(
        {
          exception_type: 'error',
          exception: { name: 'E', frames: [], cause: { name: null, frames: [] } },
        },
        linked.tell,
      ),
    ).toEqual({
      exception_type: 'error',
      exception: { name: 'E', frames: [], cause: { name: 'Error', frames: [] } },
    });
    expect(linked.texts[0]).toContain('exception.cause.name (sent as "Error")');
    const absent = told();
    expect(wireCrash({ exception_type: 'error', exception: { frames: [] } }, absent.tell)).toEqual({
      exception_type: 'error',
      exception: { frames: [] },
    });
    expect(absent.texts).toEqual([]);
  });

  it('coerces every nested part to the shape the worker reads, told once for the whole crash', () => {
    const { texts, tell } = told();
    const wire = wireCrash(
      {
        exception_type: 'error',
        signatures: ['ok', 5],
        exception: {
          name: 5,
          reason: { secret: 1 },
          domain: 7,
          frames: [
            {
              trace: 'at a',
              user: 'x',
              hidden: 1,
              debug_id: 2,
              origin: 3,
              variables: 'v',
              context: 'c',
              data: 'd',
              keep: 'k',
            },
            { trace: 'at b', data: { source: 1, member: 2, line: 'l', column: 'c', other: 'o' } },
            { trace: 5 },
            null,
            'at c',
          ],
          cause: {
            name: 'C',
            reason: 9,
            frames: 'x',
            cause: 'not-a-link',
          },
          suppressed: [{ name: 'S', frames: null }, 3],
        },
      },
      tell,
    );
    expect(wire).toEqual({
      exception_type: 'error',
      exception: {
        name: 'Error',
        frames: [
          { trace: 'at a', keep: 'k' },
          { trace: 'at b', data: { other: 'o' } },
        ],
        cause: { name: 'C', frames: [] },
        suppressed: [{ name: 'S', frames: [] }],
      },
    });
    expect(texts).toEqual([
      'Report crash does not fit crash.json, parts left out: exception.name (sent as "Error"), exception.reason, exception.domain, ' +
        'exception.frames[0].user, exception.frames[0].hidden, exception.frames[0].debug_id, exception.frames[0].origin, ' +
        'exception.frames[0].variables, exception.frames[0].context, exception.frames[0].data, exception.frames[1].data.source, ' +
        'exception.frames[1].data.member, exception.frames[1].data.line, exception.frames[1].data.column, ' +
        'exception.frames: 3 of 5 entries, exception.cause.reason, exception.cause.frames, exception.cause.cause, ' +
        'exception.suppressed[0].frames, exception.suppressed: 1 of 2 entries, signatures',
    ]);
  });

  it('treats null as absent for an optional part, and leaves out a suppressed that is not a list', () => {
    const { texts, tell } = told();
    const wire = wireCrash(
      {
        exception: {
          name: 'E',
          reason: null,
          frames: [{ trace: 'at a', data: null, user: null }],
          cause: null,
          suppressed: 'x',
        },
      },
      tell,
    );
    expect(wire).toEqual({
      exception: {
        name: 'E',
        reason: null,
        frames: [{ trace: 'at a', data: null, user: null }],
        cause: null,
      },
    });
    expect(texts).toEqual([
      'Report crash does not fit crash.json, parts left out: exception.suppressed',
    ]);
  });

  it('leaves out a cause chain deeper than 64 links', () => {
    let link: Record<string, unknown> = { name: 'Last', frames: [] };
    for (let i = 0; i < 70; i += 1) link = { name: `L${i}`, frames: [], cause: link };
    const { texts, tell } = told();
    const wire = wireCrash({ exception: link }, tell);
    let depth = 0;
    for (let at = (wire as unknown as CrashJson).exception.cause; at !== undefined; at = at.cause)
      depth += 1;
    expect(depth).toBe(63);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toMatch(/parts left out: exception(\.cause){63}\.cause \(too deep\)$/);
  });

  it('keeps a signatures list of strings', () => {
    const { texts, tell } = told();
    expect(wireCrash({ exception: { name: 'E', frames: [] }, signatures: ['a'] }, tell)).toEqual({
      exception: { name: 'E', frames: [] },
      signatures: ['a'],
    });
    expect(texts).toEqual([]);
  });

  it('names the first 32 fixes and counts the rest', () => {
    const { texts, tell } = told();
    const frames = Array.from({ length: 40 }, () => ({ trace: 'at f', user: 'yes' }));
    wireCrash({ exception: { name: 'E', frames } }, tell);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('exception.frames[31].user and 8 more');
    expect(texts[0]).not.toContain('exception.frames[32]');
  });
});

/** The hostile crashes round 15 found: every one is copied, or stripped, in bounded work. */
describe('wireCrash and strippedCrash in bounded work', () => {
  const link = (name: string): Record<string, unknown> => ({
    name,
    reason: 'SECRET',
    frames: [{ trace: `at ${name}` }],
  });
  /** Every level holds the next `fanOut` times as suppressed (and once as cause): fanOut^depth links of JSON. */
  const fanned = (fanOut: number, depth = 64): Record<string, unknown> => {
    let at = link('L0');
    for (let i = 1; i < depth; i += 1) {
      const next = link(`L${i}`);
      next.cause = at;
      next.suppressed = Array.from({ length: fanOut }, () => at);
      at = next;
    }
    return at;
  };
  const self = (): Record<string, unknown> => {
    const e = link('Self');
    e.suppressed = [e, e];
    e.cause = e;
    return e;
  };
  const deep = (): Record<string, unknown> => {
    let at = link('Bottom');
    for (let i = 0; i < 1_000_000; i += 1) at = { ...link('D'), cause: at };
    return at;
  };
  const fresh = (n: number): Record<string, unknown> => ({
    ...link(`F${n}`),
    get cause() {
      return fresh(n + 1);
    },
    get suppressed() {
      return [fresh(n + 1), fresh(n + 1)];
    },
  });
  const proxy = (): Record<string, unknown> =>
    new Proxy(link('P'), {
      get: (target, key) =>
        key === 'suppressed' ? Array.from({ length: 3 }, proxy) : target[key as string],
    });

  /** A view of `value` that counts every property read, at any depth (the same object always gets the same view: cycles stay cycles). */
  const counted = <T>(value: T, counter: { reads: number }): T => {
    const views = new WeakMap<object, object>();
    const wrap = (v: unknown): unknown => {
      if (typeof v !== 'object' || v === null) return v;
      let view = views.get(v);
      if (view === undefined) {
        view = new Proxy(v, {
          get(target, key, receiver) {
            counter.reads += 1;
            return wrap(Reflect.get(target, key, receiver));
          },
        });
        views.set(v, view);
      }
      return view;
    };
    return wrap(value) as T;
  };
  /**
   * The reads both walks may take: the JSON copy's 25,000-node budget (a node is about two reads) and the stripping. Measured 66 to
   * 54,112 over the cases below (1M frames the most); an unbounded walk of any of them reads a million or more.
   */
  const READS = 100_000;

  it.each([
    ['suppressed = [e, e] on itself', self],
    ['a fan-out 2 chain 64 deep', () => fanned(2)],
    ['a fan-out 3 chain 64 deep', () => fanned(3)],
    ['a cause chain 1M deep', deep],
    [
      '1M suppressed links',
      () => ({ ...link('W'), suppressed: Array.from({ length: 1_000_000 }, () => link('S')) }),
    ],
    [
      '1M frames',
      () => ({
        ...link('M'),
        frames: Array.from({ length: 1_000_000 }, () => ({ trace: 'at m' })),
      }),
    ],
    ['getters that make a fresh tree on every read', () => fresh(0)],
    ['a Proxy that makes fresh links', proxy],
  ])('%s', (_name, make) => {
    const exception = make();
    // In WORK, not time (round 16: ci-local forbids wall-clock asserts): every property read of the crash, through a counting view of
    // it, is a unit. Each input is unbounded as JSON (2^64 links, a million, endless); both walks together read at most READS.
    const counter = { reads: 0 };
    const crash = counted(
      { exception_type: 'error', ndkCrash: false, handled: true, exception },
      counter,
    );
    const { texts, tell } = told();
    const wire = wireCrash(crash, tell) as unknown as CrashJson | undefined;
    const stripped = strippedCrash(crash);
    expect(counter.reads).toBeLessThan(READS);
    expect(wire?.exception.name).toBe((exception as { name: string }).name);
    expect(stripped?.exception.name).toBe((exception as { name: string }).name);
    expect(texts.length).toBeLessThanOrEqual(1);
    expect(JSON.stringify(wire).length).toBeLessThan(64 * 1024 * 1024);
  });

  // Round 16: a list whose holes (or primitives) take no link from the budget was walked to its length: a sparse `suppressed` of length
  // 2^32-1 blocked for about 53 s, a Proxy of length 2^53 never ended. A TRIPWIRE list: past `ceiling` reads it reports length 0 and
  // answers every entry with a fresh link, which spends the walker's link (and JSON) budget. The walker reads the length only ONCE
  // (round 17), so the fresh links are what end an unbounded walk: it fails here instead of hanging the suite.
  const tripwire = (length: number, entry: (i: number) => unknown, ceiling = 100_000) => {
    const state = { reads: 0, tripped: false };
    const list = new Proxy([] as unknown[], {
      get(target, key, receiver) {
        if (key === 'length') {
          if (state.reads > ceiling) state.tripped = true;
          return state.tripped ? 0 : length;
        }
        if (typeof key === 'string' && /^\d+$/.test(key)) {
          state.reads += 1;
          if (state.reads > ceiling) state.tripped = true;
          return state.tripped ? { name: 'Tripped', frames: [] } : entry(Number(key));
        }
        return Reflect.get(target, key, receiver);
      },
      has: (_target, key) => typeof key === 'string' && /^\d+$/.test(key) && Number(key) < length,
    });
    return { list, state };
  };

  it.each([
    ['holes (a sparse list of length 2^32-1)', 2 ** 32 - 1, () => undefined],
    ['primitives', 2 ** 32 - 1, () => 0],
    ['a Proxy of length 2^53 - 1', Number.MAX_SAFE_INTEGER, () => undefined],
  ])('a `suppressed` list of %s is scanned only so far (a cap like the frames one)', (_name, length, entry) => {
    // strippedCrash looks at MAX_LINK_SCAN entries; wireCrash first copies under the JSON budget (25,000 nodes, a hole costs one),
    // then strips what is over it: the budget plus the scan.
    for (const [run, most] of [
      [(crash: unknown) => strippedCrash(crash), 4 * 64],
      [(crash: unknown) => wireCrash(crash, () => {}), 25_000 + 4 * 64],
    ] as const) {
      const { list, state } = tripwire(length, entry);
      const out = run({ exception: { name: 'E', frames: [], suppressed: list } }) as unknown as
        | CrashJson
        | undefined;
      expect(state.tripped).toBe(false);
      expect(state.reads).toBeLessThanOrEqual(most);
      expect(out?.exception.name).toBe('E');
    }
  });

  it('a `suppressed` list scanned past its cap keeps the links found before it, never more than the link budget', () => {
    // Real links after 300 non-links are past the scan: none is kept; the first links of a list ARE kept.
    const late = Array.from({ length: 400 }, (_, i) => (i < 300 ? 0 : link(`late${i}`)));
    const early = Array.from({ length: 400 }, (_, i) => (i < 3 ? link(`early${i}`) : 0));
    const kept = (suppressed: unknown[]) =>
      (
        strippedCrash({ exception: { ...link('E'), suppressed } }) as unknown as {
          exception: { suppressed: Array<{ name: string }> };
        }
      ).exception.suppressed.map((l) => l.name);
    expect(kept(late)).toEqual([]);
    expect(kept(early)).toEqual(['early0', 'early1', 'early2']);
    // Exactly at the edge: the entry at index 255 is scanned, the one at 256 is not.
    const edge = (at: number) =>
      Array.from({ length: at + 1 }, (_, i) => (i === at ? link('edge') : 0));
    expect(kept(edge(255))).toEqual(['edge']);
    expect(kept(edge(256))).toEqual([]);
  });

  it('a crash over the copy budget is sent stripped, told why', () => {
    const { texts, tell } = told();
    const wire = wireCrash({ exception: fanned(2) }, tell) as unknown as CrashJson;
    expect(texts).toEqual([
      'Report crash cannot be serialised (over the JSON budget): sent stripped to its exception names and frames',
    ]);
    expect(JSON.stringify(wire)).not.toContain('SECRET');
    expect(wire.exception.name).toBe('L63');
  });
});
