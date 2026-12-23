import { describe, expect, it, vi } from 'vitest';
import { type Fake, type FakePromise, FIXTURE_FILE, fakeZone, KEY } from './fake-zone.test-helper';
import {
  hookZoneUncaughtRejections,
  type ZoneHookOptions,
  type ZoneUncaught,
} from './rejection-origin-zone';

const stackless = { hasFrames: (s: string) => /^\s*at\s|@\S+:\d+:\d+/m.test(s) };

const base = (fake: Fake): ZoneHookOptions => ({
  global: fake.global,
  Native: fake.global.Promise as unknown as PromiseConstructor,
  hasFrames: stackless.hasFrames,
  onUnhandled: () => undefined,
});

function hook(fake: Fake, extra: Partial<ZoneHookOptions> = {}) {
  const seen: Array<{ reason: unknown; promise: unknown; stack: string | undefined }> = [];
  const result = hookZoneUncaughtRejections({
    ...base(fake),
    ...extra,
    onUnhandled: (reason, promise, holder) => seen.push({ reason, promise, stack: holder.stack }),
  });
  return { result, seen };
}

// An app function, so a stack names a call site that is NOT zone's.
function appRejectsFromExecutor(P: FakePromise, reason: unknown): void {
  void new P(function appExecutor(_res, rej) {
    rej(reason);
  });
}
function appRejectsStatically(P: FakePromise, reason: unknown): void {
  void P.reject(reason);
}

describe('hookZoneUncaughtRejections', () => {
  it('reports an executor reject with the APP frame first (zone.js`s own frames are cut off)', () => {
    const fake = fakeZone();
    const { result, seen } = hook(fake);
    expect(result).toBeDefined();
    appRejectsFromExecutor(fake.global.Promise, 'x');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.reason).toBe('x');
    const frames = (seen[0]?.stack ?? '').split('\n').filter((l) => /^\s*at\s/.test(l));
    expect(frames[0]).toMatch(/appExecutor/);
    // the constructor frame zone.js has BETWEEN the executor and its caller is cut too
    expect(frames[1]).toMatch(/appRejectsFromExecutor/);
    expect(seen[0]?.stack).not.toMatch(/ZoneAwarePromise/);
    expect(seen[0]?.stack).not.toMatch(/resolveRejected|settle|onceWrapper/);
    result?.stop();
  });

  it('cuts zone.js`s resolver however it was CALLED (V8 names the frame by the caller: `reject`, `Object.reject`)', () => {
    const fake = fakeZone();
    const { result, seen } = hook(fake);
    let resolver: ((r: unknown) => void) | undefined;
    void new fake.global.Promise((_res, rej) => {
      resolver = rej;
    });
    const holder = { r: resolver as (r: unknown) => void };
    function appCallsAMethod(): void {
      holder.r('late');
    }
    appCallsAMethod();
    const frames = (seen[0]?.stack ?? '').split('\n').filter((l) => /^\s*at\s/.test(l));
    expect(frames[0]).toMatch(/appCallsAMethod/);
    result?.stop();
  });

  it('a `throw` in an executor is cut the same way (zone.js`s catch path: leading frames of its file)', () => {
    const fake = fakeZone();
    const { result, seen } = hook(fake);
    function appThrows(): void {
      void new fake.global.Promise(function appThrowingExecutor() {
        throw 'thrown';
      });
    }
    appThrows();
    const frames = (seen[0]?.stack ?? '').split('\n').filter((l) => /^\s*at\s/.test(l));
    // the executor has unwound by the time zone.js catches: the caller is the top frame
    expect(frames[0]).toMatch(/appThrows/);
    expect(seen[0]?.stack).not.toMatch(/fake-zone/);
    result?.stop();
  });

  it('a rejection raised from zone.js`s own drain has NO call site: its stack is empty, never zone.js`s frames', () => {
    const fake = fakeZone();
    const { result, seen } = hook(fake);
    return fake.drainReject('derived').then(() => {
      expect(seen).toHaveLength(1);
      expect(seen[0]?.stack).toBe('');
      result?.stop();
    });
  });

  it.each([
    [
      'Node`s own scheduler frame',
      'Error: x\n    at processTicksAndRejections (node:internal/process/task_queues:105:5)',
    ],
  ])('%s is not an application call site either', (_name, stack) => {
    const fake = fakeZone();
    const { result, seen } = hook(fake);
    fake.list.push({ rejection: 'engine', promise: {}, name: 'Error', message: 'x', stack });
    expect(seen[0]?.stack).toBe('');
    result?.stop();
  });

  it('cuts the LEADING run from zone.js`s file even at a location the probe never saw (a derived link reached through the drain)', () => {
    const fake = fakeZone();
    const { result, seen } = hook(fake);
    const zoneFile = FIXTURE_FILE;
    const stack = `Error: x\n    at drain (${zoneFile}:900:1)\n    at again (${zoneFile}:901:1)\n    at app (https://app.test/app.js:7:3)\n    at run (${zoneFile}:902:1)`;
    fake.list.push({ rejection: 'async', promise: {}, name: 'Error', message: 'x', stack });
    // the application's frame leads; zone.js's later frame (it ran the app) is context
    expect(seen[0]?.stack?.split('\n')[0]).toBe('    at app (https://app.test/app.js:7:3)');
    result?.stop();
  });

  it('with the SDK and zone.js in ONE file the hook stays out (no zone.js file to tell its drain frames by: the marker frame stands)', () => {
    // zone.js's frames carry the SDK hook's own file name, as when both are bundled together
    const hookFile = FIXTURE_FILE.replace('fake-zone.test-helper', 'rejection-origin-zone');
    const fake = fakeZone('__zone_symbol__', (stack) => stack.replaceAll(FIXTURE_FILE, hookFile));
    const { result } = hook(fake);
    expect(result).toBeUndefined();
    expect(Object.hasOwn(fake.list, 'push')).toBe(false);
    expect(Object.hasOwn(fake.list, 'shift')).toBe(false);
  });

  it('every entry of a multi-item push is reported (and a probe-shaped single item is not the only case)', () => {
    const fake = fakeZone();
    const { result, seen } = hook(fake);
    fake.list.push(
      {
        rejection: 'one',
        promise: {},
        name: 'Error',
        message: 'x',
        stack: 'Error: x\n    at a (app.js:1:1)',
      },
      {
        rejection: 'two',
        promise: {},
        name: 'Error',
        message: 'x',
        stack: 'Error: x\n    at b (app.js:2:1)',
      },
    );
    expect(seen.map((e) => e.reason)).toEqual(['one', 'two']);
    result?.stop();
  });

  it('calls onDrained for what zone.js drains (shift), returns the entry, and stops when stopped', () => {
    const fake = fakeZone();
    const drained: unknown[] = [];
    const onError = vi.fn();
    const result = hookZoneUncaughtRejections({
      ...base(fake),
      onError,
      onDrained: (reason) => drained.push(reason),
    });
    appRejectsStatically(fake.global.Promise, 'd1');
    const entry = fake.list.shift();
    expect(entry?.rejection).toBe('d1');
    expect(drained).toEqual(['d1']);
    expect(fake.list.shift()).toBeUndefined(); // an empty list drains nothing
    expect(onError).not.toHaveBeenCalled();
    expect(drained).toEqual(['d1']);
    result?.stop();
    expect(Object.hasOwn(fake.list, 'shift')).toBe(false);
  });

  it('after stop() a shift another patcher chained over ours reports nothing', () => {
    const fake = fakeZone();
    const drained: unknown[] = [];
    const result = hookZoneUncaughtRejections({
      ...base(fake),
      onDrained: (reason) => drained.push(reason),
    });
    const ours = fake.list.shift;
    const chained = function (this: ZoneUncaught[]): ZoneUncaught | undefined {
      return ours.apply(this, []);
    };
    fake.list.shift = chained;
    result?.stop();
    appRejectsStatically(fake.global.Promise, 'quiet');
    expect(fake.list.shift()?.rejection).toBe('quiet');
    expect(drained).toEqual([]);
  });

  it('a failing onDrained goes to onError and still hands zone.js its entry', () => {
    const fake = fakeZone();
    const onError = vi.fn();
    const result = hookZoneUncaughtRejections({
      ...base(fake),
      onError,
      onDrained: () => {
        throw new Error('drained failed');
      },
    });
    appRejectsStatically(fake.global.Promise, 'd2');
    expect(fake.list.shift()?.rejection).toBe('d2');
    expect(onError).toHaveBeenCalledTimes(1);
    result?.stop();
  });

  it('works without an onDrained, and cuts lines the zone-error plugin annotates with the zone name', () => {
    const fake = fakeZone('__zone_symbol__', (stack) =>
      stack
        .split('\n')
        .map((l) => (/^\s*at\s/.test(l) ? `${l} [angular]` : l))
        .join('\n'),
    );
    const { result, seen } = hook(fake, {
      currentStack: () =>
        (new Error().stack ?? '')
          .split('\n')
          .map((l) => (/^\s*at\s/.test(l) ? `${l} [angular]` : l))
          .join('\n'),
    });
    expect(result).toBeDefined();
    appRejectsStatically(fake.global.Promise, 'annotated');
    fake.list.shift();
    expect(seen[0]?.stack?.split('\n')[0]).toMatch(/appRejectsStatically/);
    expect(seen[0]?.stack).not.toMatch(/fake-zone/);
    result?.stop();
  });

  it('learns EVERY zone-side file: the zone-error plugin`s own frame sits above zone.js`s', () => {
    const fake = fakeZone('__zone_symbol__', (stack) =>
      stack.replace(
        /^([^\n]*)\n/,
        '$1\n    at new ZoneAwareError (https://z.test/zone-error.js:1:1)\n',
      ),
    );
    const { result, seen } = hook(fake);
    expect(result).toBeDefined();
    fake.list.push({
      rejection: 'plugin',
      promise: {},
      name: 'Error',
      message: 'x',
      stack: `Error: x\n    at new ZoneAwareError (https://z.test/zone-error.js:9:9)\n    at drain (${FIXTURE_FILE}:900:1)\n    at app (https://app.test/app.js:7:3)`,
    });
    expect(seen[0]?.stack?.split('\n')[0]).toBe('    at app (https://app.test/app.js:7:3)');
    result?.stop();
  });

  it.each([
    [
      'V8',
      'Error: x\n    at JSON.stringify (<anonymous>)\n    at readable (FILE:1891:1)\n    at app (https://app.test/app.js:7:3)',
    ],
    [
      'Firefox/Safari',
      'stringify@[native code]\nreadable@FILE:1891:1\napp@https://app.test/app.js:7:3',
    ],
  ])('a reason zone.js could not stringify: the engine`s own frame and zone.js`s message code are cut (%s)', (_engine, template) => {
    const fake = fakeZone();
    const { result, seen } = hook(fake);
    fake.list.push({
      rejection: 'circular',
      promise: {},
      name: 'TypeError',
      message: 'x',
      stack: template.replaceAll('FILE', FIXTURE_FILE).replace('Error: x', 'TypeError: x'),
    });
    expect(seen[0]?.stack?.split('\n')[0]).toMatch(/app/);
    expect(seen[0]?.stack).not.toMatch(/stringify|readable/);
    result?.stop();
  });

  it.each([
    [
      'Firefox',
      `drain@${'FILE'}:5:1\nbThen@https://app.test/app.js:2:2\npromise callback*nativeSchedule@${'FILE'}:6:1\nrunApp@https://app.test/app.js:11:3`,
    ],
    [
      'V8',
      `Error: x\n    at app (https://app.test/app.js:2:2)\n    at async scheduler (https://app.test/app.js:11:3)`,
    ],
  ])('the stack ends at an async boundary: what scheduled the work is not the call (%s)', (engine, template) => {
    const fake = fakeZone();
    const { result, seen } = hook(fake);
    fake.list.push({
      rejection: 'async-boundary',
      promise: {},
      name: 'Error',
      message: 'x',
      stack: template.replaceAll('FILE', FIXTURE_FILE),
    });
    expect(seen[0]?.stack).toMatch(/^\s*(?:bThen@|at app )/);
    expect(seen[0]?.stack).not.toMatch(/runApp|scheduler|nativeSchedule/);
    expect(engine).toBeDefined();
    result?.stop();
  });

  it.each([
    [
      'a V8 function NAMED async',
      '    at async (https://app.test/app.js:2:2)\n    at caller (https://app.test/app.js:3:3)',
      'caller',
    ],
    [
      'a Firefox function name with a star',
      'a*b/<@https://app.test/app.js:2:2\ncaller@https://app.test/app.js:3:3',
      'caller',
    ],
    [
      'a star in the URL',
      'fn@https://app.test/a*b.js:2:2\ncaller@https://app.test/app.js:3:3',
      'caller',
    ],
    [
      'a V8 name with a star and an @ in the path',
      '    at Object.a*b (https://cdn.test/npm/app@1.0.0/main.js:2:2)\n    at caller (https://app.test/app.js:3:3)',
      'caller',
    ],
    [
      'a plain V8 name with a star and an @ in the path',
      '    at fn*x (https://cdn.test/npm/app@1.0.0/main.js:2:2)\n    at caller (https://app.test/app.js:3:3)',
      'caller',
    ],
    [
      'a one-word Firefox name with a star',
      'ab*c@https://app.test/app.js:2:2\ncaller@https://app.test/app.js:3:3',
      'caller',
    ],
    [
      'a Firefox `EventHandler*` label',
      'fn@https://app.test/app.js:2:2\nSomeHandler*sched@https://app.test/app.js:4:4',
      null,
    ],
    [
      'a Firefox `FrameRequestCallback*` label',
      'fn@https://app.test/app.js:2:2\nFrameRequestCallback*sched@https://app.test/app.js:4:4',
      null,
    ],
    [
      'a Firefox `MutationCallback*` label',
      'fn@https://app.test/app.js:2:2\nMutationCallback*sched@https://app.test/app.js:4:4',
      null,
    ],
    [
      'a Firefox `EventHandlerNonNull*` label',
      'fn@https://app.test/app.js:2:2\nEventHandlerNonNull*sched@https://app.test/app.js:4:4',
      null,
    ],
    [
      'a Firefox `async*` label',
      'fn@https://app.test/app.js:2:2\nasync*outer@https://app.test/app.js:4:4',
      null,
    ],
    [
      'a Firefox `EventListener.handleEvent*` label',
      'fn@https://app.test/app.js:2:2\nEventListener.handleEvent*x@https://app.test/app.js:5:5',
      null,
    ],
  ])('%s is not an async boundary (or is one, for the labels)', (_name, stack, kept) => {
    const fake = fakeZone();
    const { result, seen } = hook(fake);
    fake.list.push({ rejection: 'b', promise: {}, name: 'Error', message: 'x', stack });
    if (kept === 'caller') expect(seen[0]?.stack).toMatch(/caller/);
    else expect(seen[0]?.stack).toBe('fn@https://app.test/app.js:2:2');
    result?.stop();
  });

  it('with only async-boundary frames after the zone.js ones there is no call site at all', () => {
    const fake = fakeZone();
    const { result, seen } = hook(fake);
    fake.list.push({
      rejection: 'only-async',
      promise: {},
      name: 'Error',
      message: 'x',
      stack: `drain@${FIXTURE_FILE}:5:1\npromise callback*nativeSchedule@${FIXTURE_FILE}:6:1\nrunApp@https://app.test/app.js:11:3`,
    });
    expect(seen[0]?.stack).toBe('');
    result?.stop();
  });

  it('stays out when the current stack shares no frame with the probes, or cannot be read', () => {
    const fake = fakeZone();
    expect(
      hook(fake, { currentStack: () => 'Error\n    at x (a.js:1:1)\n    at y (a.js:2:2)' }).result,
    ).toBeUndefined();
    expect(hook(fake, { currentStack: () => undefined }).result).toBeUndefined();
    expect(Object.hasOwn(fake.list, 'push')).toBe(false);
  });

  it('strips the zone-error plugin`s ` [zone]` suffix from the stack it hands over (no parser knows it)', () => {
    const fake = fakeZone();
    const { result, seen } = hook(fake);
    fake.list.push({
      rejection: 'suffixed',
      promise: {},
      name: 'Error',
      message: 'x',
      stack: 'Error: x\n    at app (https://app.test/app.js:1:1) [angular]',
    });
    expect(seen[0]?.stack).toBe('    at app (https://app.test/app.js:1:1)');
    result?.stop();
  });

  it('an executor that RESOLVES records nothing', () => {
    const fake = fakeZone();
    const { result, seen } = hook(fake);
    void new fake.global.Promise((resolve) => resolve(1));
    expect(seen).toEqual([]);
    result?.stop();
  });

  it('reports a static Promise.reject the same way, and hands the promise over', () => {
    const fake = fakeZone();
    const { result, seen } = hook(fake);
    appRejectsStatically(fake.global.Promise, null);
    expect(seen[0]?.reason).toBeNull();
    expect(typeof seen[0]?.promise).toBe('object');
    const frames = (seen[0]?.stack ?? '').split('\n').filter((l) => /^\s*at\s/.test(l));
    expect(frames[0]).toMatch(/appRejectsStatically/);
    result?.stop();
  });

  it('does not report the install-time probe, and the probe never reaches the list zone.js drains', () => {
    const fake = fakeZone();
    const { result, seen } = hook(fake);
    expect(seen).toEqual([]);
    expect(fake.list).toEqual([]);
    result?.stop();
  });

  it('keeps zone.js working: an entry is still pushed (and the push returns the new length), so zone.js reports it as before', () => {
    const fake = fakeZone();
    const { result } = hook(fake);
    appRejectsStatically(fake.global.Promise, 'y');
    expect(fake.list).toHaveLength(1);
    expect(fake.list[0]?.rejection).toBe('y');
    expect(fake.list.push({ rejection: 1 } as ZoneUncaught)).toBe(2);
    result?.stop();
  });

  it('does not replace Promise (Zone.assertZonePatched compares it) or touch its prototype', () => {
    const fake = fakeZone();
    const before = fake.global.Promise;
    const proto = Object.getOwnPropertyNames(before.prototype);
    const { result } = hook(fake);
    expect(fake.global.Promise).toBe(before);
    expect(Object.getOwnPropertyNames(before.prototype)).toEqual(proto);
    result?.stop();
  });

  it('honours a custom zone symbol prefix (Zone.__symbol__ is asked, not assumed)', () => {
    const fake = fakeZone('__Zone_custom_');
    const { result, seen } = hook(fake);
    expect(result).toBeDefined();
    appRejectsStatically(fake.global.Promise, 'z');
    expect(seen).toHaveLength(1);
    result?.stop();
  });

  it('stops: the original push is back, and nothing is reported afterwards', () => {
    const fake = fakeZone();
    const { result, seen } = hook(fake);
    result?.stop();
    expect(Object.hasOwn(fake.list, 'push')).toBe(false);
    appRejectsStatically(fake.global.Promise, 'after');
    expect(seen).toEqual([]);
    expect(fake.list).toHaveLength(1);
  });

  it('on stop leaves a push another patcher chained over it (and goes quiet)', () => {
    const fake = fakeZone();
    const { result, seen } = hook(fake);
    const ours = fake.list.push;
    const other = function (this: unknown, ...items: ZoneUncaught[]): number {
      return ours.apply(this as ZoneUncaught[], items);
    };
    fake.list.push = other;
    result?.stop();
    expect(fake.list.push).toBe(other);
    appRejectsStatically(fake.global.Promise, 'quiet');
    expect(seen).toEqual([]);
    expect(fake.list).toHaveLength(1);
  });

  it('chains over a push that is already an own property (a second copy of the SDK) and restores it', () => {
    const fake = fakeZone();
    const prior = vi.fn(function (this: ZoneUncaught[], ...items: ZoneUncaught[]) {
      return Array.prototype.push.apply(this, items);
    });
    fake.list.push = prior;
    const { result, seen } = hook(fake);
    appRejectsStatically(fake.global.Promise, 'chained');
    expect(seen).toHaveLength(1);
    expect(prior).toHaveBeenCalled();
    result?.stop();
    expect(fake.list.push).toBe(prior);
  });

  it('never breaks zone.js when the report callback throws: the entry is still pushed, the failure goes to onError', () => {
    const fake = fakeZone();
    const onError = vi.fn();
    const result = hookZoneUncaughtRejections({
      ...base(fake),
      onUnhandled: (reason) => {
        if (reason === 'boom') throw new Error('callback failed');
      },
      onError,
    });
    expect(result).toBeDefined();
    appRejectsStatically(fake.global.Promise, 'boom');
    expect(fake.list).toHaveLength(1);
    expect(onError).toHaveBeenCalledTimes(1);
    result?.stop();
  });

  it('reads the stack lazily, once: nothing is formatted until the holder is asked, and never twice', () => {
    let reads = 0;
    let counting = false;
    const fake = fakeZone('__zone_symbol__', undefined, (error) => {
      if (!counting) return;
      const text = error.stack;
      Object.defineProperty(error, 'stack', {
        get: () => {
          reads++;
          return text;
        },
        configurable: true,
      });
    });
    let holder: { stack?: string } | undefined;
    const result = hookZoneUncaughtRejections({
      ...base(fake),
      onUnhandled: (_r, _p, h) => {
        holder = h;
      },
    });
    counting = true; // after the install probe
    appRejectsStatically(fake.global.Promise, 'lazy');
    expect(reads).toBe(0);
    expect(typeof holder?.stack).toBe('string');
    expect(typeof holder?.stack).toBe('string');
    expect(reads).toBe(1);
    result?.stop();
  });

  it('a stack that cannot be read is no stack (never a throw into the report)', () => {
    const fake = fakeZone();
    let broken = false;
    let holder: { stack?: string } | undefined;
    const result = hookZoneUncaughtRejections({
      ...base(fake),
      hasFrames: (line) => {
        if (broken) throw new Error('hostile parser');
        return stackless.hasFrames(line);
      },
      onUnhandled: (_r, _p, h) => {
        holder = h;
      },
    });
    appRejectsStatically(fake.global.Promise, 'unreadable');
    broken = true;
    expect(holder?.stack).toBeUndefined();
    result?.stop();
  });

  it('answers the same stack on every read and lets the error go after the first', () => {
    const fake = fakeZone();
    let holder: { stack?: string } | undefined;
    const result = hookZoneUncaughtRejections({
      ...base(fake),
      onUnhandled: (_r, _p, h) => {
        holder = h;
      },
    });
    appRejectsStatically(fake.global.Promise, 'twice');
    const first = holder?.stack;
    expect(typeof first).toBe('string');
    (fake.list[0] as ZoneUncaught).stack = 'changed afterwards';
    expect(holder?.stack).toBe(first);
    result?.stop();
  });

  describe('stays out', () => {
    it('without a Zone global', () => {
      const fake = fakeZone();
      expect(
        hook({ ...fake, global: { Promise: fake.global.Promise } as never }).result,
      ).toBeUndefined();
    });

    it('when Zone has no __symbol__', () => {
      const fake = fakeZone();
      const global = { Promise: fake.global.Promise, Zone: {} };
      expect(hook({ ...fake, global } as never).result).toBeUndefined();
    });

    it('when Zone.__symbol__ does not answer a string key', () => {
      const fake = fakeZone();
      (fake.global.Promise as unknown as Record<number, unknown>)[42] = fake.list; // a list is there under the key it answers
      const global = { Promise: fake.global.Promise, Zone: { __symbol__: () => 42 } };
      expect(hook({ ...fake, global } as never).result).toBeUndefined();
    });

    it('when the Promise carries no list (a polyfill replaced zone`s Promise: not zone`s)', () => {
      const fake = fakeZone();
      delete (fake.global.Promise as unknown as Record<string, unknown>)[KEY];
      expect(hook(fake).result).toBeUndefined();
    });

    it('when the list is not an array', () => {
      const fake = fakeZone();
      (fake.global.Promise as unknown as Record<string, unknown>)[KEY] = {};
      expect(hook(fake).result).toBeUndefined();
    });

    it('when the probe yields no frames: zone.js`s own frames could not be told from the app`s (restoring the list)', () => {
      const fake = fakeZone();
      const result = hookZoneUncaughtRejections({
        ...base(fake),
        hasFrames: () => false,
        onUnhandled: () => undefined,
      });
      expect(result).toBeUndefined();
      expect(Object.hasOwn(fake.list, 'push')).toBe(false);
    });

    it('when zone.js never pushes the probe (a version that behaves differently), restoring the list', () => {
      const fake = fakeZone();
      const silent = class {
        constructor(executor?: (a: () => void, b: () => void) => void) {
          executor?.(
            () => undefined,
            () => undefined,
          );
        }
        static reject(): object {
          return {};
        }
      };
      Object.assign(silent, { [KEY]: fake.list });
      const result = hookZoneUncaughtRejections({
        global: fake.global,
        Native: silent as unknown as PromiseConstructor,
        hasFrames: stackless.hasFrames,
        onUnhandled: () => undefined,
      });
      expect(result).toBeUndefined();
      expect(Object.hasOwn(fake.list, 'push')).toBe(false);
    });

    it('a failing probe with no onError given is silent (the hook just stays out)', () => {
      const fake = fakeZone();
      const failing = class {
        constructor() {
          throw new Error('no construct');
        }
      };
      Object.assign(failing, { [KEY]: fake.list });
      expect(
        hookZoneUncaughtRejections({
          ...base(fake),
          Native: failing as unknown as PromiseConstructor,
        }),
      ).toBeUndefined();
    });

    it('when only the static probe can be read (the executor path pushes nothing)', () => {
      const fake = fakeZone();
      const half = class {
        constructor(executor?: (a: () => void, b: () => void) => void) {
          executor?.(
            () => undefined,
            () => undefined,
          );
        }
        static reject(reason: unknown): object {
          return fake.global.Promise.reject(reason);
        }
      };
      Object.assign(half, { [KEY]: fake.list });
      expect(
        hookZoneUncaughtRejections({
          ...base(fake),
          Native: half as unknown as PromiseConstructor,
        }),
      ).toBeUndefined();
      expect(Object.hasOwn(fake.list, 'push')).toBe(false);
    });

    it('when only the executor probe can be read (the static `reject` pushes nothing)', () => {
      const fake = fakeZone();
      const half = class {
        constructor(executor?: (a: () => void, b: (r: unknown) => void) => void) {
          try {
            executor?.(
              () => undefined,
              (r) => fake.list.push({ rejection: r, promise: {}, stack: new Error().stack }),
            );
          } catch {
            // no catch-path push in this model
          }
        }
        static reject(): object {
          return {};
        }
      };
      Object.assign(half, { [KEY]: fake.list });
      expect(
        hookZoneUncaughtRejections({
          ...base(fake),
          Native: half as unknown as PromiseConstructor,
        }),
      ).toBeUndefined();
      expect(Object.hasOwn(fake.list, 'push')).toBe(false);
    });

    it('when the probe throws, reporting through onError and restoring the list', () => {
      const fake = fakeZone();
      const failing = class extends (fake.global.Promise as unknown as new () => object) {
        constructor() {
          super();
          throw new Error('no construct');
        }
      };
      Object.assign(failing, { [KEY]: fake.list });
      const onError = vi.fn();
      const result = hookZoneUncaughtRejections({
        global: fake.global,
        Native: failing as unknown as PromiseConstructor,
        hasFrames: stackless.hasFrames,
        onUnhandled: () => undefined,
        onError,
      });
      expect(result).toBeUndefined();
      expect(onError).toHaveBeenCalledTimes(1);
      expect(Object.hasOwn(fake.list, 'push')).toBe(false);
    });
  });

  it('cuts a V8 header of several lines (the message carries the reason`s own text) without taking a fake frame from it', () => {
    const fake = fakeZone();
    const { result, seen } = hook(fake);
    const reason = { toString: () => 'text\n    at fake (evil.js:1:1)' };
    appRejectsStatically(fake.global.Promise, reason);
    const frames = (seen[0]?.stack ?? '').split('\n').filter((l) => /^\s*at\s/.test(l));
    expect(frames[0]).toMatch(/appRejectsStatically/);
    expect(seen[0]?.stack).not.toContain('evil.js');
    result?.stop();
  });

  it('on an engine whose stack has no header (Firefox, Safari: `fn@url:line:col`) it cuts zone frames the same way', () => {
    const toFirefox = (stack: string): string =>
      stack
        .split('\n')
        .filter((l) => /^\s*at\s/.test(l))
        .map((l) => {
          const m = /^\s*at\s+(?:(.*?)\s+\()?(.*?)\)?$/.exec(l);
          return `${m?.[1] ?? ''}@${m?.[2] ?? ''}`;
        })
        .join('\n');
    const fake = fakeZone('__zone_symbol__', toFirefox);
    const { result, seen } = hook(fake, { currentStack: () => toFirefox(new Error().stack ?? '') });
    expect(result).toBeDefined();
    appRejectsStatically(fake.global.Promise, 'ff');
    const lines = (seen[0]?.stack ?? '').split('\n');
    expect(lines[0]).toMatch(/^appRejectsStatically@/);
    expect(seen[0]?.stack).not.toMatch(/resolveRejected|settle|onceWrapper/);
    result?.stop();
  });
});
