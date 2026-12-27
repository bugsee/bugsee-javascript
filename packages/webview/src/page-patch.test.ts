// #859: the rows the bridge holds carry the capture nonce, and a page owns Array.prototype (index setters, species, patched methods, the
// iterator) and Function.prototype.bind. With ALL of those patched, a page must see no row and no nonce, and the behaviour must be the one
// an unpatched page gets.
//
// Between `installArrayTraps` and `restore` no array, `for...of` or array method is used in the test body (it would reach the hooks):
// results are collected into strings.
import { describe, expect, it } from 'vitest';
import { createFrameSink } from './frame-sink';
import { createHostBridge } from './host-bridge';
import { installArrayTraps } from './page-array-traps.test-helper';
import { createPendingRing } from './pending-ring';

const NONCE = 'NONCE-SECRET-7f3a';
const ROW = 'ROWTEXT-SECRET';
const leak = (text: string): boolean => text.includes('SECRET');

const hello = `{"b":2,"k":"hello","sdk":"${ROW}"}`;
const bye = '{"b":2,"k":"bye"}';
const secure = (n: number): string => `{"b":2,"k":"secure","areas":"${ROW}${n}"}`;
const blackout = (on: boolean): string => `{"b":2,"k":"blackout","a":${on}}`;
const entry = (n: number): string => `{"b":2,"k":"entry","t":"log","s":${n},"p":"${ROW}-${n}"}`;
const report = (n: number): string => `{"b":2,"k":"report","n":${n},"p":"${ROW}"}`;

/** Every ring path (push, secure coalescing, each eviction kind, endSession, beginSession filtering, take with a limit and ageing) as ONE string. */
function ringScenario(): string {
  let out = '';
  const take = (ring: ReturnType<typeof createPendingRing>, now: number, limit?: number): void => {
    const taken = ring.take(now, limit);
    if (taken === undefined) {
      out += '[none]';
      return;
    }
    out += `[d${taken.dropped}:`;
    for (let i = 0; i < taken.rows.length; i += 1) out += `${taken.rows.get(i)}|`;
    out += ']';
  };
  // 1. ordinary eviction, secure coalescing, aged rows
  const a = createPendingRing(4);
  const s1 = a.beginSession('k');
  a.push(s1, hello, 0);
  a.push(s1, secure(1), 0);
  a.push(s1, secure(2), 0); // replaces the first
  a.push(s1, entry(1), 0);
  a.push(s1, entry(2), 0);
  a.push(s1, entry(3), 1); // over the bound: the oldest ordinary row goes
  take(a, 60_000, s1.id); // aged rows dropped
  // 2. protected-row eviction: blackout superseded, newest report sacrificed, bye
  const b = createPendingRing(3);
  const s2 = b.beginSession('k');
  b.push(s2, blackout(true), 0);
  b.push(s2, report(1), 0);
  b.push(s2, blackout(false), 0);
  b.push(s2, report(2), 0); // blackout(true) is superseded
  b.push(s2, bye, 0);
  b.push(s2, report(3), 0);
  out += `[size${b.size}]`;
  take(b, 0);
  // 3. endSession, a replacement session of another key, limited takes
  const c = createPendingRing();
  const s3 = c.beginSession('k');
  c.push(s3, hello, 0);
  c.push(s3, entry(1), 0);
  c.push(s3, bye, 0);
  c.endSession(s3);
  const s4 = c.beginSession('k');
  c.push(s4, hello, 0);
  c.push(s4, entry(2), 0);
  out += `[count${c.countUpTo(s3.id)}/${c.countUpTo(s4.id)}]`;
  take(c, 0, s3.id);
  take(c, 0, s3.id);
  take(c, 0);
  // the pull flavour: peek (commit later), a drain with a budget that fits some rows only, aged and oversize rows
  const d = createPendingRing();
  const s6 = d.beginSession('k');
  d.push(s6, hello, 0);
  for (let i = 1; i <= 6; i += 1) d.push(s6, entry(i), i === 2 ? -10_000 : 0);
  d.push(s6, `{"b":2,"k":"entry","t":"log","p":"${'x'.repeat(400)}"}`, 0);
  const peeked = d.peek(0, 120, (raw) => raw);
  out += `[peek:`;
  for (let i = 0; i < peeked.rows.length; i += 1) out += `${peeked.rows.get(i)}|`;
  out += `d${peeked.dropped}o${peeked.oversize}m${peeked.more}]`;
  peeked.commit();
  const drained = d.drain(0, 100000);
  out += `[drain:`;
  for (let i = 0; i < drained.rows.length; i += 1) out += `${drained.rows.get(i)}|`;
  out += `d${drained.dropped}o${drained.oversize}m${drained.more}]`;
  const s5 = c.beginSession('other'); // drops the other key's rows
  c.push(s5, hello, 0);
  take(c, 0);
  return out;
}

describe('a page that patches Array.prototype and Function.prototype.bind (#859)', () => {
  it('the pending ring: no row or nonce is seen, and the behaviour equals an unpatched page', () => {
    const expected = ringScenario();
    expect(expected).toContain(ROW); // the scenario really moves rows
    const traps = installArrayTraps(leak, { bind: true, objectPrototype: true });
    let actual = '';
    try {
      actual = ringScenario();
    } finally {
      traps.restore();
    }
    expect(traps.leaks()).toBe(0);
    expect(actual).toBe(expected);
  });

  const transports = ['android', 'webkit'] as const;
  for (const transport of transports) {
    it(`the ${transport} host bridge: held, stamped rows are flushed to the sink with no row or nonce seen by the page`, () => {
      const run = (patched: boolean): string => {
        const traps = patched
          ? installArrayTraps(leak, { bind: true, objectPrototype: true })
          : undefined;
        let out = '';
        let timer: (() => void) | undefined;
        try {
          const global: Record<string, unknown> = {};
          const bridge = createHostBridge({
            global,
            nonce: NONCE,
            transport,
            maxBuffer: 5,
            now: () => 0,
            setTimeout: (fn) => {
              timer = fn;
              return 1;
            },
          });
          for (let i = 0; i < 9; i += 1) bridge.post(i === 0 ? hello : entry(i)); // 9 rows into a ring of 5: evictions while held
          bridge.post(secure(1));
          bridge.post(secure(2));
          const post = (raw: string): void => {
            out += `${raw}\n`;
          };
          if (transport === 'android') global.BugseeBridge = { post };
          else global.webkit = { messageHandlers: { BugseeBridge: { postMessage: post } } };
          timer?.(); // the late-attach retry flushes the ring
          bridge.post(entry(99)); // and a row posted afterwards goes straight through the pinned sink
          bridge.end();
        } finally {
          traps?.restore();
        }
        return `${out}#${traps?.leaks() ?? 0}`;
      };
      const expected = run(false);
      expect(expected).toContain(NONCE);
      expect(expected).toContain(ROW);
      const actual = run(true);
      expect(actual).toBe(expected); // the same rows, same nonce, same order, and `#0` leaks
    });
  }

  it('the frame sink: held rows are delivered when the object appears, with nothing seen by the page', () => {
    const run = (patched: boolean): string => {
      const traps = patched
        ? installArrayTraps(leak, { bind: true, objectPrototype: true })
        : undefined;
      let out = '';
      let timer: (() => void) | undefined;
      try {
        const global: Record<string, unknown> = {};
        const sink = createFrameSink({
          global,
          transport: 'android',
          maxBuffer: 3,
          now: () => 0,
          setTimeout: (fn) => {
            timer = fn;
            return 1;
          },
        });
        for (let i = 0; i < 6; i += 1) sink.post(entry(i)); // 6 rows into a ring of 3: evictions while held
        global.BugseeFrame = {
          postMessage: (raw: string) => {
            out += `${raw}\n`;
          },
        };
        timer?.();
        sink.post(entry(99));
      } finally {
        traps?.restore();
      }
      return `${out}#${traps?.leaks() ?? 0}`;
    };
    const expected = run(false);
    expect(expected).toContain(ROW);
    expect(run(true)).toBe(expected);
  });

  it('control: the iterator, bind and Object.prototype hooks each fire on their own', () => {
    const traps = installArrayTraps(leak, { bind: true, objectPrototype: true });
    let seen = 0;
    try {
      const plain: string[] = [`{"n":"${NONCE}"}`];
      for (const row of plain) {
        if (row !== '') seen += 1;
      }
      const afterIterator = traps.leaks();
      const sink = (raw: string): void => void raw;
      sink.bind(undefined)(`{"n":"${NONCE}"}`);
      const afterBind = traps.leaks();
      const bag: Record<string, unknown> = { nonce: NONCE };
      void bag.onError; // a name the bag lacks: looked up on Object.prototype
      const afterGetter = traps.leaks();
      const holder = {} as Record<number, string>;
      holder[0] = `{"n":"${NONCE}"}`;
      expect(afterIterator).toBeGreaterThan(0);
      expect(afterBind).toBeGreaterThan(afterIterator);
      expect(afterGetter).toBeGreaterThan(afterBind);
      expect(traps.leaks()).toBeGreaterThan(afterGetter);
    } finally {
      traps.restore();
    }
    expect(seen).toBe(1);
  });

  it('control: the same traps DO see a nonce-stamped row in a plain array', () => {
    const traps = installArrayTraps(leak);
    try {
      const held: string[] = [];
      held[held.length] = `{"n":"${NONCE}"}`;
      held.push(`{"n":"${NONCE}"}`);
    } finally {
      traps.restore();
    }
    expect(traps.leaks()).toBeGreaterThanOrEqual(2);
  });
});
