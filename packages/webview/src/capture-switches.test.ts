import { type CaptureProvider, createMultiKeyEmitter, type DetectionProvider } from '@bugsee/core';
import { describe, expect, it, vi } from 'vitest';
import bridgeSchema from '../bridge-protocol.schema.json' with { type: 'json' };
import {
  CAPTURE_SWITCHES,
  createCaptureSwitches,
  gateCaptureProvider,
  gateDetectionProvider,
  gateSource,
} from './capture-switches';

const fakeProvider = (over: Partial<CaptureProvider> = {}) => {
  const calls: string[] = [];
  const provider: CaptureProvider = {
    name: 'p',
    controllingOption: 'com.bugsee.option.capture.logs' as never,
    init: () => {
      calls.push('init');
    },
    start: () => {
      calls.push('start');
    },
    stop: () => {
      calls.push('stop');
    },
    ...over,
  };
  return { provider, calls };
};

describe('createCaptureSwitches', () => {
  it('lists the switches a host can drive, named like the launch options', () => {
    expect([...CAPTURE_SWITCHES]).toEqual([
      'captureNetwork',
      'captureWebSocket',
      'captureLogs',
      'captureBreadcrumbs',
      'captureSystemTraces',
      'captureSystemEvents',
      'detectCrashes',
    ]);
  });

  it('every switch is ON until native says otherwise', () => {
    const s = createCaptureSwitches();
    for (const name of CAPTURE_SWITCHES) {
      expect(s.allows(name)).toBe(true);
    }
  });

  it('apply() sets only the named switches, and turns them back on', () => {
    const s = createCaptureSwitches();
    s.apply({ captureLogs: false, detectCrashes: false });
    expect(s.allows('captureLogs')).toBe(false);
    expect(s.allows('detectCrashes')).toBe(false);
    expect(s.allows('captureNetwork')).toBe(true);
    s.apply({ captureLogs: true });
    expect(s.allows('captureLogs')).toBe(true);
    expect(s.allows('detectCrashes')).toBe(false); // untouched by a partial map
  });

  it.each([
    [undefined],
    [null],
    ['x'],
    [1],
    [true],
    [[]],
    [[{ captureLogs: false }]],
    [Object.assign([], { captureLogs: false })],
  ])('a malformed map (%j) is ignored whole, silently', (map) => {
    const onError = vi.fn();
    const s = createCaptureSwitches(onError);
    s.apply(map);
    expect(CAPTURE_SWITCHES.every((n) => s.allows(n))).toBe(true);
    expect(onError).not.toHaveBeenCalled();
  });

  it('an unknown key is ignored (a newer native may send more), a known one beside it still applies', () => {
    const onError = vi.fn();
    const s = createCaptureSwitches(onError);
    s.apply({ captureTeleport: false, captureLogs: false });
    expect(s.allows('captureLogs')).toBe(false);
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([
    ['false', 'string'],
    ['true', 'string'],
    [0, 'number'],
    [1, 'number'],
    [null, 'object'],
    [{}, 'object'],
  ])('a non-boolean value (%j) fails closed: OFF, reported once per switch', (value, type) => {
    const onError = vi.fn();
    const s = createCaptureSwitches(onError);
    s.apply({ captureLogs: value });
    s.apply({ captureLogs: value });
    expect(s.allows('captureLogs')).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe(
      `captureLogs must be a boolean (got ${type}); using false`,
    );
    s.apply({ captureBreadcrumbs: value });
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it('a prototype-polluted map is not read through the chain: only own keys count', () => {
    const s = createCaptureSwitches();
    const map = Object.create({ captureLogs: false });
    s.apply(map);
    expect(s.allows('captureLogs')).toBe(true);
  });

  it('a throwing onError never escapes apply()', () => {
    const s = createCaptureSwitches(() => {
      throw new Error('host');
    });
    expect(() => s.apply({ captureLogs: 'no' })).not.toThrow();
    expect(s.allows('captureLogs')).toBe(false);
  });

  it('bind() reports the current value at once, then every CHANGE (not a repeat)', () => {
    const s = createCaptureSwitches();
    const seen: boolean[] = [];
    s.bind('captureLogs', (on) => seen.push(on));
    expect(seen).toEqual([true]);
    s.apply({ captureLogs: false });
    s.apply({ captureLogs: false });
    s.apply({ captureNetwork: false }); // another switch
    s.apply({ captureLogs: true });
    expect(seen).toEqual([true, false, true]);
  });

  it('a listener that throws is reported and does not stop the others or the apply', () => {
    const onError = vi.fn();
    const s = createCaptureSwitches(onError);
    const seen: boolean[] = [];
    s.bind('captureLogs', () => {
      throw new Error('listener');
    });
    s.bind('captureLogs', (on) => seen.push(on));
    onError.mockClear(); // the immediate calls
    s.apply({ captureLogs: false });
    expect(seen).toEqual([true, false]);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe('listener');
  });

  it('a value that arrives BEFORE a binding is delivered to it at bind time', () => {
    const s = createCaptureSwitches();
    s.apply({ captureLogs: false });
    const seen: boolean[] = [];
    s.bind('captureLogs', (on) => seen.push(on));
    expect(seen).toEqual([false]);
  });
});

describe('gateCaptureProvider (a provider that native can switch at runtime)', () => {
  const setup = (over: Partial<CaptureProvider> = {}, onError?: (e: unknown) => void) => {
    const s = createCaptureSwitches(onError);
    const { provider, calls } = fakeProvider(over);
    const gated = gateCaptureProvider(provider, s, 'captureLogs', onError);
    return { s, gated, calls, provider };
  };

  it('keeps the provider identity the coordinator relies on', () => {
    const { gated, provider } = setup();
    expect(gated.name).toBe(provider.name);
    expect(gated.controllingOption).toBe(provider.controllingOption);
  });

  it('delegates init once, and start/stop while the switch is on', () => {
    const { gated, calls } = setup();
    const init = {} as never;
    gated.init(init);
    gated.start({} as never);
    gated.stop();
    expect(calls).toEqual(['init', 'start', 'stop']);
  });

  it('off while running stops the provider; on resumes it with the SAME launch options; stop() ends it for good', () => {
    const starts: unknown[] = [];
    const calls: string[] = [];
    const { s, gated } = setup({
      start: (o) => {
        starts.push(o);
        calls.push('start');
      },
      stop: () => {
        calls.push('stop');
      },
    });
    const opts = { tag: 'launch-options' } as never;
    gated.start(opts);
    s.apply({ captureLogs: false });
    expect(calls).toEqual(['start', 'stop']);
    s.apply({ captureLogs: true });
    expect(starts).toEqual([opts, opts]);
    gated.stop();
    s.apply({ captureLogs: false });
    s.apply({ captureLogs: true });
    expect(calls).toEqual(['start', 'stop', 'start', 'stop']); // a stopped session is never resurrected by native
  });

  it('a switch made BEFORE the coordinator starts the provider holds: off means it is not started, on starts it', () => {
    const { s, gated, calls } = setup();
    s.apply({ captureLogs: false });
    gated.start({} as never);
    expect(calls).toEqual([]);
    s.apply({ captureLogs: true });
    expect(calls).toEqual(['start']);
  });

  it('off when it is not running and on when it is running are no-ops (no double start / stop)', () => {
    const { s, gated, calls } = setup();
    s.apply({ captureLogs: false });
    s.apply({ captureLogs: false });
    gated.start({} as never);
    s.apply({ captureLogs: true });
    s.apply({ captureLogs: true });
    gated.stop();
    gated.stop();
    expect(calls).toEqual(['start', 'stop']);
  });

  it('a start that throws on resume is reported, the provider is released, and the next change retries', () => {
    const onError = vi.fn();
    let fail = false;
    const calls: string[] = [];
    const { s, gated } = setup(
      {
        prepareSnapshot: () => [{ k: 'x' }] as never,
        start: () => {
          calls.push('start');
          if (fail) throw new Error('boom');
        },
        stop: () => {
          calls.push('stop');
        },
      },
      onError,
    );
    gated.start({} as never);
    s.apply({ captureLogs: false });
    fail = true;
    s.apply({ captureLogs: true });
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe('boom');
    expect(calls).toEqual(['start', 'stop', 'start', 'stop']); // released after the failed resume
    expect(gated.prepareSnapshot?.({ start: 0, end: 1 })).toBeUndefined(); // and it does not count as running
    fail = false;
    s.apply({ captureLogs: false });
    s.apply({ captureLogs: true });
    expect(calls.slice(-1)).toEqual(['start']);
  });

  it('a stop that throws on switch-off is reported and the provider counts as stopped', () => {
    const onError = vi.fn();
    const { s, gated } = setup(
      {
        stop: () => {
          throw new Error('stop-boom');
        },
      },
      onError,
    );
    gated.start({} as never);
    expect(() => s.apply({ captureLogs: false })).not.toThrow();
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe('stop-boom');
  });

  it('a start() that throws propagates to the coordinator (it reports and isolates it)', () => {
    const { gated } = setup({
      start: () => {
        throw new Error('start-boom');
      },
    });
    expect(() => gated.start({} as never)).toThrow('start-boom');
  });

  it('prepareSnapshot is offered only while the provider runs', () => {
    const entries = [{ k: 'x' }] as never;
    const { s, gated } = setup({ prepareSnapshot: () => entries });
    expect(gated.prepareSnapshot?.({ start: 0, end: 1 })).toBeUndefined(); // not started
    gated.start({} as never);
    expect(gated.prepareSnapshot?.({ start: 0, end: 1 })).toBe(entries);
    s.apply({ captureLogs: false });
    expect(gated.prepareSnapshot?.({ start: 0, end: 1 })).toBeUndefined();
  });

  it('has no prepareSnapshot when the provider has none', () => {
    const { gated } = setup();
    expect(gated.prepareSnapshot).toBeUndefined();
  });
});

describe('gateCaptureProvider: a stop that fails, and what the provider writes', () => {
  const build = (stopFailures: number, onError?: (e: unknown) => void) => {
    const s = createCaptureSwitches(onError);
    const calls: string[] = [];
    const added: string[] = [];
    const real = {
      addEntry: (e: { id?: string }) => {
        added.push(`one:${e.id}`);
      },
      addEntries: (es: readonly { id?: string }[]) => {
        added.push(`many:${es.length}`);
      },
      clear: vi.fn(),
    };
    let writer: typeof real | undefined;
    let failures = stopFailures;
    const gated = gateCaptureProvider(
      {
        name: 'p',
        init: (init) => {
          writer = init.captureAggregator as never;
        },
        start: () => {
          calls.push('start');
        },
        stop: () => {
          calls.push('stop');
          if (failures-- > 0) throw new Error('stop failed');
        },
      },
      s,
      'captureLogs',
      onError,
    );
    gated.init({ operations: {}, captureAggregator: real } as never);
    const write = (id: string) => (writer as typeof real).addEntry({ id });
    return { s, gated, calls, added, write, writer: () => writer as typeof real, real };
  };
  const opts = { get: (_k: string, f: unknown) => f, has: () => false };

  it('forwards every other init field to the provider unchanged', () => {
    const s = createCaptureSwitches();
    const operations = {};
    const seen: unknown[] = [];
    const gated = gateCaptureProvider(
      {
        name: 'p',
        init: (init) => seen.push(init.operations),
        start: () => undefined,
        stop: () => undefined,
      },
      s,
      'captureLogs',
    );
    gated.init({ operations, captureAggregator: {} } as never);
    expect(seen).toEqual([operations]);
    expect(seen[0]).toBe(operations);
  });

  it('hands the provider an aggregator that forwards while it runs, and shuts once it is stopped', () => {
    const { s, gated, added, write, writer } = build(0);
    gated.start(opts as never);
    write('a');
    writer().addEntries([{}, {}] as never);
    expect(added).toEqual(['one:a', 'many:2']);
    s.apply({ captureLogs: false });
    write('b');
    writer().addEntries([{}] as never);
    expect(added).toEqual(['one:a', 'many:2']);
    s.apply({ captureLogs: true });
    write('c');
    expect(added).toEqual(['one:a', 'many:2', 'one:c']);
  });

  it('clear() is never shut (it only removes data)', () => {
    const { s, gated, writer, real } = build(0);
    gated.start(opts as never);
    s.apply({ captureLogs: false });
    writer().clear();
    expect(real.clear).toHaveBeenCalledTimes(1);
  });

  it('a provider whose stop() threw before detaching cannot keep filing while the source is off', () => {
    const onError = vi.fn();
    const { s, gated, calls, added, write } = build(1, onError);
    gated.start(opts as never);
    s.apply({ captureLogs: false }); // stop() throws; the provider is still "attached"
    expect(onError).toHaveBeenCalledTimes(1);
    write('leak');
    expect(added).toEqual([]);
    s.apply({ captureLogs: true }); // the retry (stop) goes through, then it starts again
    expect(calls).toEqual(['start', 'stop', 'stop', 'start']);
    write('back');
    expect(added).toEqual(['one:back']);
  });

  it('a provider may still write from inside its own stop() (a final flush)', () => {
    const s = createCaptureSwitches();
    const added: string[] = [];
    let writer: { addEntry(e: unknown): void } | undefined;
    const gated = gateCaptureProvider(
      {
        name: 'p',
        init: (init) => {
          writer = init.captureAggregator;
        },
        start: () => undefined,
        stop: () => writer?.addEntry('final'),
      },
      s,
      'captureLogs',
    );
    gated.init({
      operations: {},
      captureAggregator: {
        addEntry: (e: unknown) => added.push(String(e)),
        addEntries: () => undefined,
        clear: () => undefined,
      },
    } as never);
    gated.start(opts as never);
    gated.stop();
    expect(added).toEqual(['final']);
    writer?.addEntry('late');
    expect(added).toEqual(['final']);
  });

  it('a stop that failed is retried when the coordinator stops the provider, and before the next start', () => {
    const { gated, calls, s } = build(2);
    gated.start(opts as never);
    s.apply({ captureLogs: false }); // stop #1 fails
    expect(() => gated.stop()).toThrow('stop failed'); // the retry (stop #2) fails too
    expect(calls).toEqual(['start', 'stop', 'stop']);
    s.apply({ captureLogs: true });
    gated.start(opts as never); // stop #3 succeeds, then exactly one start
    expect(calls).toEqual(['start', 'stop', 'stop', 'stop', 'start']);
  });

  it('a relaunch whose retry still fails starts nothing, and what the provider writes stays shut', () => {
    const onError = vi.fn();
    const { gated, calls, added, write } = build(3, onError);
    gated.start(opts as never);
    expect(() => gated.stop()).toThrow('stop failed');
    gated.start(opts as never); // retry fails again: refused and reported
    expect(calls).toEqual(['start', 'stop', 'stop']);
    expect(onError).toHaveBeenCalledTimes(1);
    write('leak');
    expect(added).toEqual([]);
  });
});

describe('gateDetectionProvider', () => {
  const setup = (onError?: (e: unknown) => void) => {
    const s = createCaptureSwitches(onError);
    const calls: string[] = [];
    const reports: unknown[] = [];
    const provider: DetectionProvider = {
      name: 'd',
      controllingOption: 'com.bugsee.option.detect.crash' as never,
      start: (_client, report) => {
        calls.push('start');
        reports.push(report);
      },
      stop: () => {
        calls.push('stop');
      },
    };
    const gated = gateDetectionProvider(provider, s, 'detectCrashes', onError);
    return { s, gated, calls, reports };
  };

  it('keeps identity, starts and stops with the coordinator while on', () => {
    const { gated, calls } = setup();
    expect(gated.name).toBe('d');
    expect(gated.controllingOption).toBe('com.bugsee.option.detect.crash');
    gated.start({} as never, () => undefined);
    gated.stop();
    expect(calls).toEqual(['start', 'stop']);
  });

  it('off stops detection; on resumes it with the SAME client and report sink', () => {
    const { s, gated, calls, reports } = setup();
    const client = {} as never;
    const sink = vi.fn(() => 'filed');
    gated.start(client, sink);
    s.apply({ detectCrashes: false });
    s.apply({ detectCrashes: true });
    expect(calls).toEqual(['start', 'stop', 'start']);
    // the sink of the resumed start forwards to the SAME coordinator sink; the one of the stopped start is dead
    const handedOut = reports as Array<(r: unknown) => unknown>;
    expect(handedOut[0]?.({ k: 1 })).toBeUndefined();
    expect(handedOut[1]?.({ k: 1 })).toBe('filed');
    expect(sink).toHaveBeenCalledTimes(1);
    gated.stop();
    s.apply({ detectCrashes: false });
    s.apply({ detectCrashes: true });
    expect(calls).toEqual(['start', 'stop', 'start', 'stop']);
  });

  it('a switch made before the coordinator starts it holds', () => {
    const { s, gated, calls } = setup();
    s.apply({ detectCrashes: false });
    gated.start({} as never, () => undefined);
    expect(calls).toEqual([]);
    s.apply({ detectCrashes: true });
    expect(calls).toEqual(['start']);
  });

  it('a failing resume is reported and released', () => {
    const onError = vi.fn();
    const s = createCaptureSwitches(onError);
    let n = 0;
    const calls: string[] = [];
    const gated = gateDetectionProvider(
      {
        name: 'd',
        start: () => {
          calls.push('start');
          if (++n === 2) throw new Error('resume-boom');
        },
        stop: () => {
          calls.push('stop');
        },
      },
      s,
      'detectCrashes',
      onError,
    );
    gated.start({} as never, () => undefined);
    s.apply({ detectCrashes: false });
    s.apply({ detectCrashes: true });
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe('resume-boom');
    expect(calls).toEqual(['start', 'stop', 'start', 'stop']);
  });
});

describe('gateDetectionProvider: a stop that fails, and the report sink', () => {
  const build = (stopFailures: number, onError?: (e: unknown) => void) => {
    const s = createCaptureSwitches(onError);
    const sinks: Array<(r: never) => unknown> = [];
    const calls: string[] = [];
    let failures = stopFailures;
    const gated = gateDetectionProvider(
      {
        name: 'd',
        start: (_c, report) => {
          calls.push('start');
          sinks.push(report as never);
        },
        stop: () => {
          calls.push('stop');
          if (failures-- > 0) throw new Error('stop failed');
        },
      },
      s,
      'detectCrashes',
      onError,
    );
    return { s, gated, sinks, calls };
  };

  it('the report sink handed to the detector is shut while native has the source off (a detector whose stop failed cannot still file)', () => {
    const { s, gated, sinks } = build(0);
    const real = vi.fn(() => 'filed');
    gated.start({} as never, real);
    const sink = sinks[0] as (r: never) => unknown;
    expect(sink({} as never)).toBe('filed');
    s.apply({ detectCrashes: false });
    expect(sink({} as never)).toBeUndefined();
    expect(real).toHaveBeenCalledTimes(1);
    s.apply({ detectCrashes: true });
    expect((sinks[1] as (r: never) => unknown)({} as never)).toBe('filed');
  });

  it('the report sink is shut once the coordinator stopped the provider, whatever native sends', () => {
    const { s, gated, sinks } = build(0);
    const real = vi.fn();
    gated.start({} as never, real);
    gated.stop();
    s.apply({ detectCrashes: true });
    (sinks[0] as (r: never) => unknown)({} as never);
    expect(real).not.toHaveBeenCalled();
  });

  it('a stop that failed on switch-off is retried when the coordinator stops the provider', () => {
    const onError = vi.fn();
    const { s, gated, calls } = build(1, onError);
    gated.start({} as never, () => undefined);
    s.apply({ detectCrashes: false });
    expect(onError).toHaveBeenCalledTimes(1);
    gated.stop();
    expect(calls).toEqual(['start', 'stop', 'stop']);
    gated.stop();
    expect(calls).toEqual(['start', 'stop', 'stop']); // done: no third attempt
  });

  it('a stop that failed on switch-off is retried before the next start', () => {
    const { s, gated, calls } = build(1);
    gated.start({} as never, () => undefined);
    s.apply({ detectCrashes: false });
    s.apply({ detectCrashes: true });
    expect(calls).toEqual(['start', 'stop', 'stop', 'start']);
  });

  it('a relaunch (stop, then start) retries a failed stop first, and refuses to start on top of a provider that is still attached', () => {
    const onError = vi.fn();
    const { s, gated, calls } = build(2, onError); // the stop fails on switch-off AND in the coordinator's stop
    gated.start({} as never, () => undefined);
    s.apply({ detectCrashes: false });
    expect(() => gated.stop()).toThrow('stop failed');
    expect(calls).toEqual(['start', 'stop', 'stop']);
    s.apply({ detectCrashes: true }); // session closed: nothing happens yet
    // third stop attempt succeeds: the relaunch releases it, then starts exactly once
    gated.start({} as never, () => undefined);
    expect(calls).toEqual(['start', 'stop', 'stop', 'stop', 'start']);
  });

  it('a relaunch whose retry still fails does not start a second copy, and reports it', () => {
    const onError = vi.fn();
    const { s, gated, calls } = build(3, onError);
    gated.start({} as never, () => undefined);
    s.apply({ detectCrashes: false });
    expect(() => gated.stop()).toThrow('stop failed');
    s.apply({ detectCrashes: true });
    expect(() => gated.start({} as never, () => undefined)).not.toThrow();
    expect(calls).toEqual(['start', 'stop', 'stop', 'stop']); // no second start
    expect(onError).toHaveBeenCalledTimes(2); // the switch-off failure and the refused relaunch
  });

  it('a sink from an earlier start stays shut after a relaunch whose retry failed (it never files into the previous session)', () => {
    const { s, gated, sinks } = build(2);
    const oldReport = vi.fn();
    const newReport = vi.fn();
    gated.start({} as never, oldReport);
    expect(() => gated.stop()).toThrow('stop failed'); // the detector may still hold its sink
    gated.start({} as never, newReport); // the retry fails again: nothing starts
    expect(sinks).toHaveLength(1);
    (sinks[0] as (r: never) => unknown)({} as never);
    expect(oldReport).not.toHaveBeenCalled();
    expect(newReport).not.toHaveBeenCalled();
    s.apply({ detectCrashes: false });
    s.apply({ detectCrashes: true });
    (sinks[0] as (r: never) => unknown)({} as never);
    expect(oldReport).not.toHaveBeenCalled();
  });

  it('a detector that reports from inside its own stop() on a coordinator stop files nothing', () => {
    const s = createCaptureSwitches();
    const report = vi.fn();
    let sink: ((r: never) => unknown) | undefined;
    const gated = gateDetectionProvider(
      {
        name: 'd',
        start: (_c, r) => {
          sink = r as never;
        },
        stop: () => sink?.({} as never),
      },
      s,
      'detectCrashes',
    );
    gated.start({} as never, report);
    gated.stop();
    expect(report).not.toHaveBeenCalled();
  });

  it('a detector whose switch-on start failed, and whose rollback failed too, cannot file with the sink it was handed', () => {
    const s = createCaptureSwitches(() => undefined);
    const report = vi.fn();
    let sink: ((r: never) => unknown) | undefined;
    let failing = false;
    const gated = gateDetectionProvider(
      {
        name: 'd',
        start: (_c, r) => {
          sink = r as never;
          if (failing) throw new Error('start failed');
        },
        stop: () => {
          if (failing) throw new Error('stop failed');
        },
      },
      s,
      'detectCrashes',
      () => undefined,
    );
    gated.start({} as never, report);
    s.apply({ detectCrashes: false });
    failing = true;
    s.apply({ detectCrashes: true }); // start throws, rollback throws: not running, native allows it
    sink?.({} as never);
    expect(report).not.toHaveBeenCalled();
  });

  it('a sink from an earlier start stays shut once a newer start is running (off then on in one session)', () => {
    const { s, gated, sinks } = build(0);
    const report = vi.fn();
    gated.start({} as never, report);
    s.apply({ detectCrashes: false });
    s.apply({ detectCrashes: true });
    (sinks[0] as (r: never) => unknown)({} as never);
    expect(report).not.toHaveBeenCalled();
    (sinks[1] as (r: never) => unknown)({} as never);
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('a rollback after a failed start that itself fails stays pending: the next start retries it first', () => {
    const onError = vi.fn();
    const s = createCaptureSwitches(onError);
    const calls: string[] = [];
    let startFails = false;
    let stopFails = false;
    const gated = gateDetectionProvider(
      {
        name: 'd',
        start: () => {
          calls.push('start');
          if (startFails) throw new Error('start failed');
        },
        stop: () => {
          calls.push('stop');
          if (stopFails) throw new Error('stop failed');
        },
      },
      s,
      'detectCrashes',
      onError,
    );
    gated.start({} as never, () => undefined);
    s.apply({ detectCrashes: false });
    startFails = true;
    stopFails = true;
    s.apply({ detectCrashes: true }); // start fails, its rollback fails too
    expect(calls).toEqual(['start', 'stop', 'start', 'stop']);
    // both failures are reported: the rollback that could not release the half-started provider, then the start itself
    expect(onError.mock.calls.map(([e]) => (e as Error).message)).toEqual([
      'stop failed',
      'start failed',
    ]);
    startFails = false;
    stopFails = false;
    s.apply({ detectCrashes: false });
    s.apply({ detectCrashes: true });
    // the pending rollback is retried (stop) before the provider starts again, exactly once
    expect(calls.slice(4)).toEqual(['stop', 'start']);
  });

  it('a retry that fails again keeps the provider stopped and is reported', () => {
    const onError = vi.fn();
    const { s, gated, calls } = build(2, onError);
    gated.start({} as never, () => undefined);
    s.apply({ detectCrashes: false });
    s.apply({ detectCrashes: true });
    expect(calls).toEqual(['start', 'stop', 'stop']);
    expect(onError).toHaveBeenCalledTimes(2);
  });
});

describe('gateSource (a listener that must not keep a stopped source alive)', () => {
  type M = { a: number; b: string };
  const setup = () => {
    const s = createCaptureSwitches();
    const source = createMultiKeyEmitter<M>();
    let subscribed = 0;
    const real = source.onAny.bind(source);
    source.onAny = ((handler: never) => {
      subscribed++;
      const off = real(handler);
      return () => {
        subscribed--;
        off();
      };
    }) as never;
    const gated = gateSource(source, s, 'captureNetwork');
    return { s, source, gated, subscribed: () => subscribed };
  };

  it('is not subscribed to the source until somebody listens, and releases it when the last listener leaves', () => {
    const { gated, subscribed } = setup();
    expect(subscribed()).toBe(0);
    const off = gated.onAny(() => undefined);
    expect(subscribed()).toBe(1);
    off();
    expect(subscribed()).toBe(0);
  });

  it('relays every channel with its payload while on', () => {
    const { gated, source } = setup();
    const seen: unknown[] = [];
    gated.onAny((name, payload) => seen.push([name, payload]));
    source.emit('a', 1);
    source.emit('b', 'x');
    expect(seen).toEqual([
      ['a', 1],
      ['b', 'x'],
    ]);
  });

  it('off releases the source though listeners remain; on re-subscribes them, once', () => {
    const { s, gated, source, subscribed } = setup();
    const seen: number[] = [];
    gated.onAny((_n, p) => seen.push(p as number));
    s.apply({ captureNetwork: false });
    expect(subscribed()).toBe(0);
    source.emit('a', 1);
    s.apply({ captureNetwork: true });
    s.apply({ captureNetwork: true });
    expect(subscribed()).toBe(1);
    source.emit('a', 2);
    expect(seen).toEqual([2]);
  });

  it('a listener added while the switch is OFF does not subscribe the source; it starts when the switch turns on', () => {
    const { s, gated, source, subscribed } = setup();
    s.apply({ captureNetwork: false });
    const seen: number[] = [];
    gated.onAny((_n, p) => seen.push(p as number));
    expect(subscribed()).toBe(0);
    s.apply({ captureNetwork: true });
    source.emit('a', 3);
    expect(seen).toEqual([3]);
  });

  it('after the last listener left, a later switch change does not subscribe the source', () => {
    const { s, gated, subscribed } = setup();
    const off = gated.onAny(() => undefined);
    off();
    s.apply({ captureNetwork: false });
    s.apply({ captureNetwork: true });
    expect(subscribed()).toBe(0);
  });
});

describe("gateSource in 'drop' mode (a source that must not re-activate)", () => {
  type M = { event: string };
  const setup = () => {
    const s = createCaptureSwitches();
    const source = createMultiKeyEmitter<M>();
    let activations = 0;
    const real = source.onAny.bind(source);
    source.onAny = ((handler: never) => {
      activations++;
      return real(handler);
    }) as never;
    const gated = gateSource(source, s, 'captureSystemEvents', 'drop');
    return { s, source, gated, activations: () => activations };
  };

  it('stays subscribed across off and on (it is never re-activated), and relays only while on', () => {
    const { s, source, gated, activations } = setup();
    const seen: string[] = [];
    gated.on('event', (e) => seen.push(e as string));
    expect(activations()).toBe(1);
    source.emit('event', 'one');
    s.apply({ captureSystemEvents: false });
    source.emit('event', 'dropped');
    s.apply({ captureSystemEvents: true });
    source.emit('event', 'two');
    expect(activations()).toBe(1);
    expect(seen).toEqual(['one', 'two']);
  });

  it('subscribes the source even when launched into the off state, and still releases it with the last listener', () => {
    const { s, source, gated, activations } = setup();
    s.apply({ captureSystemEvents: false });
    const seen: string[] = [];
    const off = gated.on('event', (e) => seen.push(e as string));
    expect(activations()).toBe(1);
    source.emit('event', 'dropped');
    off();
    s.apply({ captureSystemEvents: true });
    expect(activations()).toBe(1);
    expect(seen).toEqual([]);
  });
});

describe('the bridge schema and CAPTURE_SWITCHES agree', () => {
  it('config.capture lists exactly the switches the SDK implements, all booleans', () => {
    const props = (
      bridgeSchema as unknown as {
        definitions: {
          control: {
            properties: {
              config: {
                properties: { capture: { properties: Record<string, { type: string }> } };
              };
            };
          };
        };
      }
    ).definitions.control.properties.config.properties.capture.properties;
    expect(Object.keys(props).sort()).toEqual([...CAPTURE_SWITCHES].sort());
    expect(Object.values(props).every((p) => p.type === 'boolean')).toBe(true);
  });
});

describe('gateSource: a release that throws', () => {
  it('does not leave a stale handle: the next switch-on subscribes again', () => {
    const s = createCaptureSwitches();
    const source = createMultiKeyEmitter<{ a: number }>();
    let subscribed = 0;
    let failOnce = true;
    const real = source.onAny.bind(source);
    source.onAny = ((handler: never) => {
      subscribed++;
      const off = real(handler);
      return () => {
        off();
        if (failOnce) {
          failOnce = false;
          throw new Error('restore failed');
        }
      };
    }) as never;
    const gated = gateSource(source, s, 'captureNetwork');
    const seen: number[] = [];
    gated.onAny((_n, p) => seen.push(p as number));
    expect(() => s.apply({ captureNetwork: false })).not.toThrow(); // the listener guard contains it
    s.apply({ captureNetwork: true });
    expect(subscribed).toBe(2);
    source.emit('a', 7);
    expect(seen).toEqual([7]);
  });
});
