import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  foreignListenerCount,
  foreignListenersBeforeEmit,
  type ListenerSource,
  markOwnHandler,
  nodeTerminatesOnRejection,
  printFatal,
  recordForeignListeners,
  rejectionAsRaised,
  rejectionIsStrict,
  rejectionRaisesUncaught,
  rejectionSetsExitCode,
  releaseSignalToDefault,
  removeListeners,
  resolveUnhandledRejectionMode,
} from './process-policy';

const procWith = (listeners: Record<string, unknown[]>): ListenerSource =>
  ({
    on: () => {},
    off: () => {},
    listeners: (event: string) => listeners[event] ?? [],
  }) as unknown as ListenerSource;

describe('removeListeners', () => {
  it('takes off every listener for the event, a once one too, and leaves other events', () => {
    const emitter = new EventEmitter();
    const other = (): void => {};
    emitter.on(
      'uncaughtException',
      markOwnHandler(() => {}),
    );
    emitter.on('uncaughtException', () => {});
    emitter.once('uncaughtException', () => {});
    emitter.on('exit', other);
    removeListeners(emitter, 'uncaughtException');
    expect(emitter.listeners('uncaughtException')).toEqual([]);
    expect(emitter.listeners('exit')).toEqual([other]);
  });

  it('does nothing on a process that cannot list or remove', () => {
    expect(() => removeListeners({}, 'uncaughtException')).not.toThrow();
    expect(() =>
      removeListeners({ listeners: () => [() => {}] }, 'uncaughtException'),
    ).not.toThrow();
  });
});

describe('markOwnHandler / foreignListenerCount', () => {
  it('does not count Bugsee’s own listeners as the host’s', () => {
    // Bugsee installs more than one listener for the same event (a reporting provider plus launch's
    // policy), so a raw listener count can never answer "does the host handle this too?".
    const ours = markOwnHandler(() => {});
    const alsoOurs = markOwnHandler(() => {});
    expect(
      foreignListenerCount(procWith({ uncaughtException: [ours, alsoOurs] }), 'uncaughtException'),
    ).toBe(0);
  });

  it('counts a host listener', () => {
    const ours = markOwnHandler(() => {});
    const host = (): void => {};
    expect(
      foreignListenerCount(procWith({ uncaughtException: [ours, host] }), 'uncaughtException'),
    ).toBe(1);
  });

  it('returns the handler it was given, so it can wrap an inline definition', () => {
    const fn = (): number => 1;
    expect(markOwnHandler(fn)).toBe(fn);
  });

  it('is scoped per event', () => {
    const host = (): void => {};
    const proc = procWith({ uncaughtException: [host], unhandledRejection: [] });
    expect(foreignListenerCount(proc, 'unhandledRejection')).toBe(0);
  });

  it('answers 0 when the runtime cannot enumerate listeners', () => {
    // The conservative answer: "no host handler", so the SDK reproduces Node's default disposition rather
    // than silently declining to act because it could not introspect an injected double.
    expect(foreignListenerCount({ on: () => {}, off: () => {} } as ListenerSource, 'x')).toBe(0);
  });

  it('ignores non-function entries', () => {
    expect(foreignListenerCount(procWith({ e: [null, 'nope'] }), 'e')).toBe(0);
  });
});

describe('printFatal', () => {
  it('prints the stack, which is the artifact operators reach for first', () => {
    const written: string[] = [];
    const error = new Error('boom');
    printFatal('[bugsee] uncaught:', error, (t) => written.push(t));
    expect(written[0]).toContain('boom');
    expect(written[0]).toContain('[bugsee] uncaught:');
    expect(written[0]).toContain('process-policy.test'); // the real stack, not just the message
  });

  it('falls back to name+message when an Error carries no stack', () => {
    const written: string[] = [];
    const error = new Error('no stack');
    error.stack = undefined;
    printFatal('x', error, (t) => written.push(t));
    expect(written[0]).toContain('Error: no stack');
  });

  it('stringifies a non-Error rejection reason', () => {
    const written: string[] = [];
    printFatal('x', { code: 42 }, (t) => written.push(t));
    expect(written[0]).toContain('[object Object]');
    printFatal('x', 'plain', (t) => written.push(t));
    expect(written[1]).toContain('plain');
  });

  it('prints a described value when String() and the stack both throw', () => {
    const written: string[] = [];
    const hostile = {
      message: 'm',
      get stack(): string {
        throw new Error('x');
      },
      toString() {
        throw new Error('y');
      },
    };
    printFatal('x', hostile, (t) => written.push(t));
    expect(written[0]).toContain('Object');
    const bare = {
      toString() {
        throw new Error('z');
      },
    };
    printFatal('x', bare, (t) => written.push(t));
    expect(written[1]).toContain('Object');
  });

  // This runs INSIDE the SDK's own uncaughtException/unhandledRejection listener, where a throw is fatal (exit 7, no upload, the real
  // reason never printed): it must never throw, whatever was thrown.
  it.each([
    ['an object with no prototype', () => Object.create(null)],
    [
      'a revoked proxy',
      () => {
        const revoked = Proxy.revocable({}, {});
        revoked.revoke();
        return revoked.proxy;
      },
    ],
    [
      'an object whose toString throws',
      () => ({
        toString() {
          throw new Error('hostile');
        },
      }),
    ],
  ])('never throws on %s', (_label, make) => {
    const written: string[] = [];
    expect(() => printFatal('x', make(), (t) => written.push(t))).not.toThrow();
    expect(written).toHaveLength(1);
    expect(written[0]?.startsWith('x ')).toBe(true);
  });

  it('prints an Error whose stack getter throws by name and message', () => {
    const written: string[] = [];
    const error = new TypeError('boom');
    Object.defineProperty(error, 'stack', {
      get() {
        throw new Error('hostile');
      },
    });
    printFatal('x', error, (t) => written.push(t));
    expect(written[0]).toContain('TypeError: boom');
  });

  it('prints the stack of an Error from another realm', () => {
    const vm = (
      globalThis as unknown as {
        process: { getBuiltinModule(id: string): { runInNewContext(source: string): unknown } };
      }
    ).process.getBuiltinModule('node:vm');
    const foreign = vm.runInNewContext('new Error("xrealm")') as Error;
    foreign.stack = 'Error: xrealm\n    at far (/app/far.js:1:1)';
    expect(foreign instanceof Error).toBe(false);
    const written: string[] = [];
    printFatal('x', foreign, (t) => written.push(t));
    expect(written[0]).toContain('at far (/app/far.js:1:1)');
  });

  it('ends with a newline so it does not run into the next log line', () => {
    const write = vi.fn();
    printFatal('x', 'y', write);
    expect((write.mock.calls[0]?.[0] as string).endsWith('\n')).toBe(true);
  });
});

describe('nodeTerminatesOnRejection', () => {
  // `preserve` reproduces NODE's outcome, so it must read what that outcome is. A host running
  // `--unhandled-rejections=warn` keeps its process alive (verified against real node: exit 0), and
  // `preserve` was calling process.exit(1) anyway -- killing a process Node would have kept running, which
  // is the exact inversion of the bug `preserve` exists to prevent.
  it.each([
    ['unset', {}, true],
    ['throw', { execArgv: ['--unhandled-rejections=throw'] }, true],
    ['strict', { execArgv: ['--unhandled-rejections=strict'] }, true],
    ['warn', { execArgv: ['--unhandled-rejections=warn'] }, false],
    ['none', { execArgv: ['--unhandled-rejections=none'] }, false],
    ['warn-with-error-code', { execArgv: ['--unhandled-rejections=warn-with-error-code'] }, false],
    ['an unknown value', { execArgv: ['--unhandled-rejections=bogus'] }, true],
  ])('reads the mode from execArgv: %s', (_label, source, expected) => {
    expect(nodeTerminatesOnRejection(source)).toBe(expected);
  });

  it('reads the mode from NODE_OPTIONS too, which execArgv does NOT reflect', () => {
    // Verified against real node: `NODE_OPTIONS=--unhandled-rejections=warn` lands in process.env only.
    expect(
      nodeTerminatesOnRejection({ env: { NODE_OPTIONS: '--unhandled-rejections=warn' } }),
    ).toBe(false);
    expect(
      nodeTerminatesOnRejection({
        env: { NODE_OPTIONS: '--max-old-space-size=4096 --unhandled-rejections=none' },
      }),
    ).toBe(false);
    expect(nodeTerminatesOnRejection({ env: { NODE_OPTIONS: '--enable-source-maps' } })).toBe(true);
    expect(nodeTerminatesOnRejection({ env: {} })).toBe(true);
  });

  it('lets the LAST occurrence win, as node does', () => {
    expect(
      nodeTerminatesOnRejection({
        execArgv: ['--unhandled-rejections=warn', '--unhandled-rejections=throw'],
      }),
    ).toBe(true);
    expect(
      nodeTerminatesOnRejection({
        execArgv: ['--unhandled-rejections=warn'],
        env: { NODE_OPTIONS: '--unhandled-rejections=strict' },
      }),
    ).toBe(false); // the command line beats NODE_OPTIONS
  });
});

// Two runtimes built on Node dispose of a rejection differently (measured on Bun 1.5.0 and Electron 33 / 45).
describe('the runtime decides what a rejection does', () => {
  const electron = { electron: '45.0.0' };
  const warnFlag = '--unhandled-rejections=warn';

  it.each([
    ['unset', []],
    ['strict', ['--unhandled-rejections=strict']],
    ['throw', ['--unhandled-rejections=throw']],
    ['warn-with-error-code', ['--unhandled-rejections=warn-with-error-code']],
  ])('an Electron main process never ends on one: %s', (_label, execArgv) => {
    const source = { type: 'browser', versions: electron, execArgv };
    expect(nodeTerminatesOnRejection(source)).toBe(false);
    expect(rejectionSetsExitCode(source)).toBe(true); // but leaves 1 behind, under every flag
  });

  it('an Electron binary that is not the main process follows Node', () => {
    expect(nodeTerminatesOnRejection({ versions: electron })).toBe(true);
    expect(nodeTerminatesOnRejection({ type: 'browser', versions: {} })).toBe(true);
    expect(nodeTerminatesOnRejection({ type: 'browser' })).toBe(true);
  });

  // #1013. A utility process never reads the flag from its argv. Since Electron 37 its mode is set natively to
  // `warn-with-error-code`; before that it applies what NODE_OPTIONS holds (measured on the real binaries).
  describe('an Electron utility process', () => {
    const utility = (version: string | undefined, over: object = {}) => ({
      type: 'utility',
      versions: version === undefined ? {} : { electron: version },
      ...over,
    });
    const modes = ['warn', 'none', 'throw', 'strict', 'warn-with-error-code'];
    const onArgv = modes.map((mode): [string, object] => [
      `${mode} on the command line`,
      { execArgv: [`--unhandled-rejections=${mode}`] },
    ]);
    const inEnv = (mode: string) => ({ env: { NODE_OPTIONS: `--unhandled-rejections=${mode}` } });
    const all: Array<[string, object]> = [
      ['no flag', {}],
      ...onArgv,
      ...modes.map((mode): [string, object] => [`${mode} in NODE_OPTIONS`, inEnv(mode)]),
    ];

    it.each(all)('survives a rejection since Electron 37, leaving exit code 1: %s', (_l, over) => {
      const source = utility('37.0.0', over);
      expect(nodeTerminatesOnRejection(source)).toBe(false);
      expect(rejectionSetsExitCode(source)).toBe(true);
      expect(rejectionRaisesUncaught(source)).toBe(false);
      expect(rejectionIsStrict(source)).toBe(false);
    });

    it.each([
      ['no flag', {}],
      ...onArgv,
    ])('ends on one before Electron 37, as Node does by default: %s', (_l, over) => {
      const source = utility('36.9.5', over as object);
      expect(nodeTerminatesOnRejection(source)).toBe(true);
      expect(rejectionSetsExitCode(source)).toBe(false);
      expect(rejectionRaisesUncaught(source)).toBe(true);
      expect(rejectionIsStrict(source)).toBe(false);
    });

    // Before 37 the runtime applies what is left in NODE_OPTIONS. Electron removes what it will not apply (a packaged app, and every
    // utility process on macOS before 34.4 and 35.1), so the child's own environment is the answer.
    it.each([
      '36.9.5',
      '35.0.3',
      '33.4.11',
      '30.5.1',
    ])('follows what NODE_OPTIONS holds in the process before Electron 37: %s', (version) => {
      expect(nodeTerminatesOnRejection(utility(version, inEnv('warn')))).toBe(false);
      expect(rejectionSetsExitCode(utility(version, inEnv('warn-with-error-code')))).toBe(true);
      expect(rejectionIsStrict(utility(version, inEnv('strict')))).toBe(true);
      expect(nodeTerminatesOnRejection(utility(version, { env: { NODE_OPTIONS: '' } }))).toBe(true);
    });

    it.each([
      ['a later major', '45.5.0', false],
      ['a prerelease of 37', '37.0.0-beta.1', false],
      ['a prerelease of 36', '36.0.0-alpha.1', true],
      ['an unreadable version', 'nightly', false],
      ['an empty version', '', false],
      ['no version', undefined, false],
    ])('takes the side of its major: %s', (_l, version, ends) => {
      expect(nodeTerminatesOnRejection(utility(version))).toBe(ends);
    });
  });

  it('Bun does not read the flag from NODE_OPTIONS, only from its own argv', () => {
    const versions = { bun: '1.5.0' };
    expect(nodeTerminatesOnRejection({ versions, env: { NODE_OPTIONS: warnFlag } })).toBe(true);
    expect(nodeTerminatesOnRejection({ versions, execArgv: [warnFlag] })).toBe(false);
    expect(
      rejectionSetsExitCode({
        versions,
        env: { NODE_OPTIONS: '--unhandled-rejections=warn-with-error-code' },
      }),
    ).toBe(false);
  });

  it.each([
    ['unset', {}, false],
    ['warn', { execArgv: [warnFlag] }, false],
    ['throw', { execArgv: ['--unhandled-rejections=throw'] }, false],
    ['on argv', { execArgv: ['--unhandled-rejections=warn-with-error-code'] }, true],
    [
      'in NODE_OPTIONS',
      { env: { NODE_OPTIONS: '--unhandled-rejections=warn-with-error-code' } },
      true,
    ],
  ])('sets the exit code only under warn-with-error-code: %s', (_label, source, expected) => {
    expect(rejectionSetsExitCode(source)).toBe(expected);
  });
});

describe('the spellings of --unhandled-rejections', () => {
  const bun = { bun: '1.5.0' };

  it.each([
    ['two arguments', { execArgv: ['--unhandled-rejections', 'warn'] }],
    ['two words in NODE_OPTIONS', { env: { NODE_OPTIONS: '--unhandled-rejections warn' } }],
    ['underscores', { execArgv: ['--unhandled_rejections=warn'] }],
    ['two arguments on Bun', { versions: bun, execArgv: ['--unhandled-rejections', 'warn'] }],
  ])('are read: %s', (_label, source) => {
    expect(nodeTerminatesOnRejection(source)).toBe(false);
  });

  it('Bun ignores the underscore spelling, so it is ignored there', () => {
    expect(
      nodeTerminatesOnRejection({ versions: bun, execArgv: ['--unhandled_rejections=warn'] }),
    ).toBe(true);
  });

  it('a flag with no value after it changes nothing', () => {
    expect(nodeTerminatesOnRejection({ execArgv: ['--unhandled-rejections'] })).toBe(true);
  });
});

// With nobody listening for the rejection, the runtime raises it as an uncaughtException, which a host listener survives.
describe('rejectionRaisesUncaught', () => {
  const flag = (mode: string) => ({ execArgv: [`--unhandled-rejections=${mode}`] });
  const bun = { bun: '1.5.0' };
  it.each([
    ['node, unset', {}, true],
    ['node, throw', flag('throw'), true],
    ['node, strict', flag('strict'), true],
    ['node, warn', flag('warn'), false],
    ['node, none', flag('none'), false],
    ['node, warn-with-error-code', flag('warn-with-error-code'), false],
    ['bun, unset', { versions: bun }, false],
    ['bun, throw', { versions: bun, ...flag('throw') }, true],
    ['bun, strict', { versions: bun, ...flag('strict') }, true],
    ['bun, warn', { versions: bun, ...flag('warn') }, false],
    ['an Electron main process', { type: 'browser', versions: { electron: '45' } }, false],
  ])('%s', (_label, source, expected) => {
    expect(rejectionRaisesUncaught(source)).toBe(expected);
  });
});

describe('the listener node:domain adds itself', () => {
  it('is not the host’s: it is there whenever anyone listens for uncaughtException', () => {
    const domainUncaughtExceptionClear = () => {};
    const host = () => {};
    expect(
      foreignListenerCount(
        procWith({ uncaughtException: [domainUncaughtExceptionClear, host] }),
        'uncaughtException',
      ),
    ).toBe(1);
  });
});

describe('rejectionAsRaised', () => {
  it('keeps the message of an Error that lost its stack', () => {
    const error = new Error('the cause');
    delete error.stack;
    expect((rejectionAsRaised(error) as Error).message).toContain('the reason "Error: the cause".');
  });

  it('keeps a reason that carries its own stack, as the runtime does', () => {
    for (const reason of [new Error('real'), { stack: 'its own' }]) {
      expect(rejectionAsRaised(reason)).toBe(reason);
    }
  });

  it.each([
    ['a string', 'boom', 'boom'],
    ['null', null, 'null'],
    ['undefined', undefined, 'undefined'],
    ['a symbol', Symbol('q'), 'Symbol(q)'],
    ['an object', { a: 1 }, '#<Object>'],
    ['an object with an inherited stack only', Object.create({ stack: 's' }), '#<Object>'],
  ])('wraps %s the way the runtime does', (_label, reason, shown) => {
    const raised = rejectionAsRaised(reason) as Error & { code: string };
    expect(raised).toBeInstanceOf(Error);
    expect([raised.name, raised.code]).toEqual([
      'UnhandledPromiseRejection',
      'ERR_UNHANDLED_REJECTION',
    ]);
    expect(raised.message.endsWith(`The promise rejected with the reason "${shown}".`)).toBe(true);
    expect(raised.message.startsWith('This error originated either by')).toBe(true);
  });

  it('never throws on a reason that refuses to be looked at', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(rejectionAsRaised(proxy)).toBeInstanceOf(Error);
  });
});

describe('releaseSignalToDefault', () => {
  const withListeners = (over: Record<string, unknown> = {}) => {
    const off = vi.fn();
    const kill = vi.fn();
    return { off, kill, listeners: () => [], pid: 99, ...over };
  };

  it('re-raises with the process own pid when no listener remains', () => {
    const proc = withListeners();
    expect(releaseSignalToDefault(proc, 'SIGTERM', () => {})).toBe(true);
    expect(proc.kill).toHaveBeenCalledWith(99, 'SIGTERM');
  });

  it('removes the handler before re-raising, so the re-raise cannot re-enter it', () => {
    const handler = () => {};
    const proc = withListeners();
    releaseSignalToDefault(proc, 'SIGTERM', handler);
    expect(proc.off).toHaveBeenCalledWith('SIGTERM', handler);
  });

  it('stands down when ANY listener remains — the host owns the shutdown', () => {
    const proc = withListeners({ listeners: () => [() => {}] });
    expect(releaseSignalToDefault(proc, 'SIGTERM', () => {})).toBe(false);
    expect(proc.kill).not.toHaveBeenCalled();
  });

  it('stands down when the process cannot enumerate listeners at all', () => {
    // An injected double or a non-Node process-like. Re-raising blind could kill a process whose host
    // handler we simply cannot see, so "unknown" has to mean "do nothing".
    const proc = withListeners({ listeners: undefined });
    expect(releaseSignalToDefault(proc, 'SIGTERM', () => {})).toBe(false);
    expect(proc.kill).not.toHaveBeenCalled();
  });

  it('never guesses a pid — a process-like without one is left alone', () => {
    // `kill(0, sig)` signals the entire PROCESS GROUP on POSIX. Defaulting the pid would turn a missing
    // field into a signal delivered to every sibling process in the group.
    const proc = withListeners({ pid: undefined });
    expect(releaseSignalToDefault(proc, 'SIGTERM', () => {})).toBe(false);
    expect(proc.kill).not.toHaveBeenCalled();
  });

  it('tolerates a process-like with no kill at all', () => {
    const proc = withListeners({ kill: undefined });
    expect(releaseSignalToDefault(proc, 'SIGTERM', () => {})).toBe(false);
  });

  it('tolerates a process-like with no off at all', () => {
    const proc = withListeners({ off: undefined });
    expect(() => releaseSignalToDefault(proc, 'SIGTERM', () => {})).not.toThrow();
  });
});

// Round 23: "does the HOST handle this?" was read from the listeners left INSIDE Bugsee's own handler. A host listener added with
// `once` / `prependOnceListener` (before launch) has already run and removed itself by then, so Bugsee counted none: it re-raised a
// SIGTERM the host was shutting down gracefully on (exit 143 mid-shutdown), and exited 1 on an exception / rejection the host had
// handled. The decision is now taken from a record of the listeners present just BEFORE the emit.
describe('recordForeignListeners / foreignListenersBeforeEmit', () => {
  const ownNoop = () => markOwnHandler(() => {});

  it.each([
    ['once', (ee: EventEmitter, l: () => void) => ee.once('evt', l)],
    ['prependOnceListener', (ee: EventEmitter, l: () => void) => ee.prependOnceListener('evt', l)],
    ['on', (ee: EventEmitter, l: () => void) => ee.on('evt', l)],
    ['prependListener', (ee: EventEmitter, l: () => void) => ee.prependListener('evt', l)],
  ])('a host listener added with %s counts for the emit it ran in, even after it removed itself', (_label, add) => {
    const ee = new EventEmitter();
    add(ee, () => {});
    const seen: number[] = [];
    ee.on(
      'evt',
      markOwnHandler(() => seen.push(foreignListenersBeforeEmit(ee, 'evt'))),
    );
    const release = recordForeignListeners(ee, 'evt');
    ee.emit('evt');
    expect(seen).toEqual([1]);
    release();
  });

  it('counts only foreign listeners, and none when the host has none', () => {
    const ee = new EventEmitter();
    const seen: number[] = [];
    ee.on('evt', ownNoop());
    ee.on(
      'evt',
      markOwnHandler(() => seen.push(foreignListenersBeforeEmit(ee, 'evt'))),
    );
    const release = recordForeignListeners(ee, 'evt');
    ee.emit('evt');
    expect(seen).toEqual([0]);
    release();
  });

  it('a host listener PREPENDED after recording began is put behind the sentinel a microtask later, and still counts', async () => {
    const ee = new EventEmitter();
    const seen: number[] = [];
    ee.on(
      'evt',
      markOwnHandler(() => seen.push(foreignListenersBeforeEmit(ee, 'evt'))),
    );
    const release = recordForeignListeners(ee, 'evt');
    const host = () => {};
    ee.prependOnceListener('evt', host);
    await Promise.resolve();
    expect(ee.listeners('evt')[1]).toBe(host); // the sentinel is first again
    ee.emit('evt');
    expect(seen).toEqual([1]);
    ee.prependListener('evt', host);
    await Promise.resolve();
    expect(ee.listeners('evt')[1]).toBe(host);
    const moved: unknown[] = [];
    ee.on('removeListener', (_event, listener) => moved.push(listener));
    ee.on('evt', () => {}); // an append leaves the sentinel first: it is not moved
    await Promise.resolve();
    expect(moved).toEqual([]);
    release();
  });

  it('answers the live count with no record (not recorded, no emit yet, released), and records only the events asked for', () => {
    const ee = new EventEmitter();
    const host = () => {};
    ee.on('other', () => {});
    ee.on('evt', host);
    expect(foreignListenersBeforeEmit(ee, 'evt')).toBe(1);
    const release = recordForeignListeners(ee, 'evt');
    ee.off('evt', host);
    expect(foreignListenersBeforeEmit(ee, 'evt')).toBe(0); // no emit yet: live (the sentinel is own)
    ee.on('evt', host);
    ee.emit('evt');
    ee.emit('other');
    ee.removeAllListeners('other');
    expect(foreignListenersBeforeEmit(ee, 'other')).toBe(0); // never recorded: live
    ee.off('evt', host);
    expect(foreignListenersBeforeEmit(ee, 'evt')).toBe(1); // the record of the emit
    release();
    expect(foreignListenersBeforeEmit(ee, 'evt')).toBe(0); // released: live again
  });

  it('one sentinel per event, shared by its holders; the last release removes it, and the newListener watch with the last event', () => {
    const ee = new EventEmitter();
    const first = recordForeignListeners(ee, 'evt');
    const second = recordForeignListeners(ee, 'evt');
    const other = recordForeignListeners(ee, 'other');
    expect(ee.listenerCount('evt')).toBe(1);
    expect(ee.listenerCount('newListener')).toBe(1);
    first();
    first(); // idempotent: the second holder still records
    expect(ee.listenerCount('evt')).toBe(1);
    second();
    expect(ee.listenerCount('evt')).toBe(0);
    expect(ee.listenerCount('newListener')).toBe(1); // still watching for 'other'
    other();
    expect(ee.listenerCount('other')).toBe(0);
    expect(ee.listenerCount('newListener')).toBe(0);
    const again = recordForeignListeners(ee, 'evt'); // a fresh record after a full release
    expect(ee.listenerCount('evt')).toBe(1);
    again();
  });

  it('a listener added for a symbol event moves no sentinel', async () => {
    const ee = new EventEmitter();
    const release = recordForeignListeners(ee, 'evt');
    const moved: unknown[] = [];
    ee.on('removeListener', (_event, listener) => moved.push(listener));
    const sym = Symbol('evt');
    ee.prependListener(sym, () => {});
    await Promise.resolve();
    expect(moved).toEqual([]);
    expect(ee.listenerCount('evt')).toBe(1);
    release();
  });

  it('a sentinel released before its microtask is not put back', async () => {
    const ee = new EventEmitter();
    const release = recordForeignListeners(ee, 'evt');
    ee.prependListener('evt', () => {});
    release();
    await Promise.resolve();
    expect(ee.listenerCount('evt')).toBe(1); // the host's alone
  });

  it('records nothing (and never throws) on a process-like that cannot carry a sentinel', () => {
    const noPrepend = { on() {}, off() {}, listeners: () => [() => {}] };
    expect(() => recordForeignListeners(noPrepend, 'evt')()).not.toThrow();
    expect(foreignListenersBeforeEmit(noPrepend, 'evt')).toBe(1); // live
    const refusing = Object.assign(new EventEmitter(), {
      prependListener() {
        throw new Error('refused');
      },
    });
    const release = recordForeignListeners(refusing, 'evt');
    expect(() => release()).not.toThrow();
    expect(refusing.listenerCount('evt')).toBe(0);
  });

  it('a process whose listeners cannot be read records 0, and its sentinel is never moved', async () => {
    const ee = new EventEmitter();
    const recorded: number[] = [];
    const release = recordForeignListeners(ee, 'evt');
    ee.on(
      'evt',
      markOwnHandler(() => recorded.push(foreignListenersBeforeEmit(ee, 'evt'))),
    );
    Object.defineProperty(ee, 'listeners', {
      value: () => {
        throw new Error('hostile');
      },
    });
    ee.prependListener('evt', () => {});
    await Promise.resolve(); // keepFirst cannot read the order: no throw out of the microtask
    expect(ee.emit('evt')).toBe(true);
    expect(recorded).toEqual([0]);
    const refusingOff = Object.assign(new EventEmitter(), {
      off() {
        throw new Error('refused');
      },
    });
    const r2 = recordForeignListeners(refusingOff, 'evt');
    expect(() => r2()).not.toThrow();
    release();
  });
});

describe('releaseSignalToDefault — decided from the listeners present BEFORE the emit (round 23)', () => {
  const procOn = () => {
    const ee = new EventEmitter() as EventEmitter & {
      kill: ReturnType<typeof vi.fn>;
      pid: number;
    };
    ee.kill = vi.fn();
    ee.pid = 42;
    return ee;
  };

  it.each([
    ['once', (ee: EventEmitter, l: () => void) => ee.once('SIGTERM', l)],
    [
      'prependOnceListener',
      (ee: EventEmitter, l: () => void) => ee.prependOnceListener('SIGTERM', l),
    ],
  ])('stands down when the host handled the signal with %s (registered before Bugsee)', (_label, add) => {
    const ee = procOn();
    const hostRan: string[] = [];
    add(ee, () => hostRan.push('host'));
    const handler = markOwnHandler(() => releaseSignalToDefault(ee, 'SIGTERM', handler));
    ee.on('SIGTERM', handler);
    const release = recordForeignListeners(ee, 'SIGTERM');
    ee.emit('SIGTERM', 'SIGTERM');
    expect(hostRan).toEqual(['host']);
    expect(ee.kill).not.toHaveBeenCalled();
    // Round 24: ours removed itself and the sentinel went with it (no Bugsee handler is left to record for). It stayed as the ONLY
    // listener before, so it swallowed the NEXT signal: "Ctrl-C again to force quit" no longer killed the process.
    expect(ee.listenerCount('SIGTERM')).toBe(0);
    expect(ee.emit('SIGTERM', 'SIGTERM')).toBe(false); // nobody listens: a real process meets node's default
    release();
    expect(ee.listenerCount('SIGTERM')).toBe(0);
  });

  it('does not count the sentinel as a remaining handler, and drops it before re-raising (it would swallow the signal)', () => {
    const ee = procOn();
    const handler = markOwnHandler(() => releaseSignalToDefault(ee, 'SIGTERM', handler));
    ee.on('SIGTERM', handler);
    const release = recordForeignListeners(ee, 'SIGTERM');
    ee.kill.mockImplementation(() => {
      expect(ee.listenerCount('SIGTERM')).toBe(0); // nothing listening when the signal is re-raised
    });
    ee.emit('SIGTERM', 'SIGTERM');
    expect(ee.kill).toHaveBeenCalledTimes(1);
    expect(foreignListenersBeforeEmit(ee, 'SIGTERM')).toBe(0); // dropped: the live count answers
    expect(() => release()).not.toThrow(); // releasing a dropped sentinel is a no-op
    expect(ee.listenerCount('newListener')).toBe(0);
  });

  it('a host listener that remains still makes it stand down, with the sentinel in the list', () => {
    const ee = procOn();
    const handler = markOwnHandler(() => releaseSignalToDefault(ee, 'SIGTERM', handler));
    ee.on('SIGTERM', handler);
    const release = recordForeignListeners(ee, 'SIGTERM');
    ee.on('SIGTERM', () => {});
    ee.emit('SIGTERM', 'SIGTERM');
    expect(ee.kill).not.toHaveBeenCalled();
    release();
  });

  it('still re-raises when Bugsee alone handled it, exactly once across two Bugsee handlers', () => {
    const ee = procOn();
    const first = markOwnHandler(() => releaseSignalToDefault(ee, 'SIGTERM', first));
    const second = markOwnHandler(() => releaseSignalToDefault(ee, 'SIGTERM', second));
    ee.on('SIGTERM', first);
    ee.on('SIGTERM', second);
    const release = recordForeignListeners(ee, 'SIGTERM');
    ee.emit('SIGTERM', 'SIGTERM');
    expect(ee.kill).toHaveBeenCalledTimes(1);
    expect(ee.kill).toHaveBeenCalledWith(42, 'SIGTERM');
    release();
  });
});

// Round 24: after the host handled the first signal with `process.once`, every Bugsee handler stood down and the sentinel stayed as the
// ONLY listener: the next SIGTERM / SIGINT / SIGHUP was swallowed ("Ctrl-C again to force quit" and an orchestrator's repeated SIGTERM
// no longer ended the process; measured exit 0 after `graceful done` where uninstrumented it is 143 / 130 / 129). The sentinel now
// leaves with the last Bugsee handler of its signal.
describe('releaseSignalToDefault — the sentinel leaves with the last Bugsee handler (round 24)', () => {
  const procOn = () => {
    const ee = new EventEmitter() as EventEmitter & {
      kill: ReturnType<typeof vi.fn>;
      pid: number;
    };
    ee.kill = vi.fn();
    ee.pid = 42;
    return ee;
  };
  const bugseeHandler = (ee: EventEmitter, signal: string) => {
    const handler = markOwnHandler(() => releaseSignalToDefault(ee, signal, handler));
    ee.on(signal, handler);
    return recordForeignListeners(ee, signal);
  };

  it.each([
    'SIGTERM',
    'SIGINT',
    'SIGHUP',
  ])('%s: a second signal after a host once handler meets no listener (two Bugsee handlers, as launch installs)', (signal) => {
    const ee = procOn();
    const hostRan: string[] = [];
    ee.once(signal, () => hostRan.push('host'));
    const releases = [bugseeHandler(ee, signal), bugseeHandler(ee, signal)];
    expect(ee.listenerCount(signal)).toBe(4); // sentinel, host, two Bugsee handlers
    expect(ee.emit(signal, signal)).toBe(true);
    expect(hostRan).toEqual(['host']);
    expect(ee.kill).not.toHaveBeenCalled(); // the first Bugsee handler to stand down must not take the record from the second
    expect(ee.listenerCount(signal)).toBe(0);
    expect(ee.emit(signal, signal)).toBe(false); // the second signal: node's default disposition
    for (const release of releases) release();
    expect(ee.listenerCount('newListener')).toBe(0);
  });

  it('a host listener that stays is left alone, and is the only one left once Bugsee stood down', () => {
    const ee = procOn();
    const host = () => {};
    ee.on('SIGTERM', host);
    const release = bugseeHandler(ee, 'SIGTERM');
    ee.emit('SIGTERM', 'SIGTERM');
    expect(ee.kill).not.toHaveBeenCalled();
    expect(ee.listeners('SIGTERM')).toEqual([host]);
    release();
    expect(ee.listeners('SIGTERM')).toEqual([host]);
  });

  it('a Bugsee handler that stays keeps the sentinel (it still records for it)', () => {
    const ee = procOn();
    const release = bugseeHandler(ee, 'SIGTERM');
    const staying = markOwnHandler(() => {});
    ee.on('SIGTERM', staying);
    ee.once('SIGTERM', () => {});
    ee.emit('SIGTERM', 'SIGTERM');
    expect(ee.kill).not.toHaveBeenCalled();
    expect(ee.listenerCount('SIGTERM')).toBe(2); // the sentinel and the staying handler
    expect(ee.listeners('SIGTERM')[1]).toBe(staying);
    release();
  });

  it('drops the sentinel when it stands down on a process that cannot re-raise (no kill)', () => {
    const ee = new EventEmitter();
    const release = bugseeHandler(ee, 'SIGTERM');
    ee.emit('SIGTERM', 'SIGTERM');
    expect(ee.listenerCount('SIGTERM')).toBe(0);
    release();
  });

  it('the next register records again: a new sentinel in front, and a host once handler counts', () => {
    const ee = procOn();
    ee.once('SIGTERM', () => {});
    const first = bugseeHandler(ee, 'SIGTERM');
    ee.emit('SIGTERM', 'SIGTERM');
    expect(ee.listenerCount('SIGTERM')).toBe(0);
    ee.once('SIGTERM', () => {});
    const second = bugseeHandler(ee, 'SIGTERM');
    expect(ee.listenerCount('SIGTERM')).toBe(3);
    ee.emit('SIGTERM', 'SIGTERM');
    expect(ee.kill).not.toHaveBeenCalled(); // the host's once handler of the second emit was recorded
    expect(ee.listenerCount('SIGTERM')).toBe(0);
    ee.emit('SIGTERM', 'SIGTERM'); // nothing is left to re-raise from either
    first();
    second();
    expect(ee.listenerCount('newListener')).toBe(0);
  });

  it('the newListener watch leaves with the last sentinel, and a stale release never retires a newer record', async () => {
    const ee = procOn();
    ee.once('SIGTERM', () => {});
    const stale = bugseeHandler(ee, 'SIGTERM');
    ee.emit('SIGTERM', 'SIGTERM'); // the only sentinel dropped at stand-down
    expect(ee.listenerCount('newListener')).toBe(0);
    const fresh = recordForeignListeners(ee, 'evt');
    expect(ee.listenerCount('newListener')).toBe(1);
    stale(); // the stale holder's release must not retire the fresh recorder
    expect(ee.listenerCount('newListener')).toBe(1);
    const another = recordForeignListeners(ee, 'another'); // still the fresh recorder: no second watch
    expect(ee.listenerCount('newListener')).toBe(1);
    another();
    const host = () => {};
    ee.prependListener('evt', host);
    await Promise.resolve();
    expect(ee.listeners('evt')[1]).toBe(host); // the fresh sentinel is still kept first
    fresh();
    expect(ee.listenerCount('newListener')).toBe(0);
    expect(ee.listeners('evt')).toEqual([host]);
  });

  it('the sentinel stays while another event still records (the watch is shared)', () => {
    const ee = procOn();
    const other = recordForeignListeners(ee, 'uncaughtException');
    const release = bugseeHandler(ee, 'SIGTERM');
    ee.emit('SIGTERM', 'SIGTERM'); // re-raised: SIGTERM's sentinel is dropped, uncaughtException's stays
    expect(ee.kill).toHaveBeenCalledTimes(1);
    expect(ee.listenerCount('newListener')).toBe(1);
    expect(ee.listenerCount('uncaughtException')).toBe(1);
    release();
    expect(ee.listenerCount('newListener')).toBe(1);
    other();
    expect(ee.listenerCount('newListener')).toBe(0);
  });
});

// Round 24 (6a): the sentinel records EVERY emit. A host once handler handles the first uncaught exception; on the second one it is
// gone, and the record must say so (an `??=` kept the first emit's count, and the SDK let the second, unhandled exception live).
describe('foreignListenersBeforeEmit — each emit is recorded anew (round 24)', () => {
  it('two emits with different foreign counts: 1, then 0', () => {
    const ee = new EventEmitter();
    ee.once('uncaughtException', () => {});
    const seen: number[] = [];
    ee.on(
      'uncaughtException',
      markOwnHandler(() => seen.push(foreignListenersBeforeEmit(ee, 'uncaughtException'))),
    );
    const release = recordForeignListeners(ee, 'uncaughtException');
    ee.emit('uncaughtException', new Error('one'));
    ee.emit('uncaughtException', new Error('two'));
    expect(seen).toEqual([1, 0]);
    release();
  });
});

// Round 24 (item 2) — a RECORDED LIMIT, asserted so a change is deliberate. The sentinel returns to the front a microtask after a
// prepend. An exception thrown, or an emit made, in the SAME synchronous turn as `prependOnceListener` reaches the prepended listener
// FIRST: it runs and removes itself before the sentinel reads, so the sentinel records none. Keeping the sentinel first synchronously
// would mean wrapping `process.prependListener`, which is not transparent (an own property on process; the method no longer the
// EventEmitter one; `EventEmitter.prototype.prependListener.call(process, …)` bypasses it on node).
describe('recordForeignListeners — a prepend in the same synchronous turn as the emit (round 24, recorded limit)', () => {
  it('the prepended once listener runs before the sentinel and is not counted', () => {
    const ee = new EventEmitter();
    const seen: number[] = [];
    ee.on(
      'evt',
      markOwnHandler(() => seen.push(foreignListenersBeforeEmit(ee, 'evt'))),
    );
    const release = recordForeignListeners(ee, 'evt');
    const order: string[] = [];
    ee.prependOnceListener('evt', () => order.push('host'));
    ee.emit('evt');
    expect(order).toEqual(['host']);
    expect(seen).toEqual([0]); // the limit
    release();
  });

  it('one microtask later the order is restored and it counts', async () => {
    const ee = new EventEmitter();
    const seen: number[] = [];
    ee.on(
      'evt',
      markOwnHandler(() => seen.push(foreignListenersBeforeEmit(ee, 'evt'))),
    );
    const release = recordForeignListeners(ee, 'evt');
    ee.prependOnceListener('evt', () => {});
    await Promise.resolve();
    ee.emit('evt');
    expect(seen).toEqual([1]);
    release();
  });
});

describe('resolveUnhandledRejectionMode', () => {
  it.each(['preserve', 'warn', 'none'] as const)('accepts %s without reporting', (mode) => {
    const onError = vi.fn();
    expect(resolveUnhandledRejectionMode(mode, onError)).toBe(mode);
    expect(onError).not.toHaveBeenCalled();
  });

  it('defaults to preserve when unset, silently', () => {
    const onError = vi.fn();
    expect(resolveUnhandledRejectionMode(undefined, onError)).toBe('preserve');
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([
    'strict',
    'WARN',
    '',
    1,
    null,
    {},
  ])('rejects invalid value %j: falls back to preserve and reports it through onError', (bad) => {
    const onError = vi.fn();
    expect(resolveUnhandledRejectionMode(bad, onError)).toBe('preserve');
    expect(onError).toHaveBeenCalledTimes(1);
    const err = onError.mock.calls[0]?.[0] as Error;
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('unhandledRejections');
    expect(err.message).toContain("'preserve' | 'warn' | 'none'");
  });

  it('never throws while describing a value JSON.stringify cannot handle', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const cases: unknown[] = [
      1n,
      circular,
      proxy,
      {
        toJSON: () => {
          throw new Error('boom');
        },
      },
      () => 1,
      Symbol('s'),
    ];
    for (const bad of cases) {
      const onError = vi.fn();
      expect(resolveUnhandledRejectionMode(bad, onError)).toBe('preserve');
      expect(onError).toHaveBeenCalledTimes(1);
    }
  });

  it('echoes a string value quoted and names the type of anything else', () => {
    const msg = (v: unknown): string => {
      const onError = vi.fn();
      resolveUnhandledRejectionMode(v, onError);
      return (onError.mock.calls[0]?.[0] as Error).message;
    };
    expect(msg('strict')).toContain('"strict"');
    expect(msg(1n)).toContain('a value of type bigint');
    expect(msg(null)).toContain('a value of type null');
  });

  it('does not require an onError sink', () => {
    expect(resolveUnhandledRejectionMode('strict', undefined)).toBe('preserve');
  });
});
