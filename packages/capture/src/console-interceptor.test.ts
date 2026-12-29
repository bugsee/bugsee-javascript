import {
  buildCrashJson,
  type CrashJson,
  deferSdkProbes,
  type LogEvent,
  parseV8Stack,
  SCRUB_INPUT_LIMIT,
  type StackFrame,
} from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type ConsoleInterceptorOptions,
  createConsoleInterceptor,
  formatConsoleArgs,
} from './console-interceptor';

const CONSOLE_METHODS = ['log', 'info', 'debug', 'warn', 'error'] as const;
type RecordedCall = { method: string; args: unknown[] };

// Swap globalThis.console for a recording fake while a test runs, so the interceptor patches the fake
// (not the test runner's console). Returns the recorded passthrough calls; restores the real console.
function installFakeConsole() {
  const calls: RecordedCall[] = [];
  const real = (globalThis as unknown as { console: unknown }).console;
  const fake: Record<string, (...args: unknown[]) => void> = {};
  for (const method of CONSOLE_METHODS) {
    fake[method] = (...args: unknown[]) => calls.push({ method, args });
  }
  (globalThis as unknown as { console: unknown }).console = fake;
  return { calls, restore: () => ((globalThis as unknown as { console: unknown }).console = real) };
}

// Read globalThis.console (the fake during a test) so we exercise the wrapper the interceptor installed.
type FakeConsole = Record<(typeof CONSOLE_METHODS)[number], (...a: unknown[]) => void>;
const con = () => (globalThis as unknown as { console: FakeConsole }).console;

const restores: Array<() => void> = [];
const fake = () => {
  const f = installFakeConsole();
  restores.push(f.restore);
  return f;
};
afterEach(() => {
  while (restores.length > 0) {
    restores.pop()?.();
  }
});

describe('formatConsoleArgs — errors from another realm', () => {
  it('prints an error-like (any realm) by its stack, else name and message', () => {
    expect(
      formatConsoleArgs(['boom', { message: 'm', stack: 'Error: m\n    at f (a.js:1:1)' }]),
    ).toBe('boom Error: m\n    at f (a.js:1:1)');
    const stackless = Object.assign(new Error('only'), { stack: undefined });
    expect(formatConsoleArgs([stackless])).toBe('Error: only');
    expect(
      formatConsoleArgs([
        { [Symbol.toStringTag]: 'DOMException', message: 'dom', name: 'AbortError' },
      ]),
    ).toBe('AbortError: dom');
  });
});

describe('formatConsoleArgs (portable default formatter)', () => {
  it('passes strings through and joins multiple args with a space', () => {
    expect(formatConsoleArgs(['hello', 'world'])).toBe('hello world');
  });

  it('stringifies plain objects and arrays as JSON', () => {
    expect(formatConsoleArgs([{ a: 1 }])).toBe('{"a":1}');
    expect(formatConsoleArgs([[1, 2]])).toBe('[1,2]');
  });

  it("renders an Error as its stack (falling back to name: message when there's no stack)", () => {
    const err = new Error('boom');
    err.stack = 'Error: boom\n  at x';
    expect(formatConsoleArgs([err])).toBe('Error: boom\n  at x');
    const noStack = new TypeError('bad');
    noStack.stack = undefined;
    expect(formatConsoleArgs([noStack])).toBe('TypeError: bad');
  });

  it('stringifies primitives (number/boolean/null/undefined) via String', () => {
    expect(formatConsoleArgs([1, true, null, undefined])).toBe('1 true null undefined');
  });

  it('is non-throwing on circular objects (json-safe)', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(formatConsoleArgs([circular])).toBe('{"self":"[Circular]"}');
  });

  it('returns an empty string for no args', () => {
    expect(formatConsoleArgs([])).toBe('');
  });
});

describe('createConsoleInterceptor — a hostile argument must not reach the app', () => {
  // BINDING: an interceptor must never alter application behavior. The capture block ran under
  // `try/finally` with no `catch`, so anything thrown while formatting escaped into the application's own
  // `console.log(...)` call AND skipped the passthrough below it — the app both crashed where it
  // previously did not, and lost the line it was trying to print.
  //
  // Not a theoretical input: a getter that throws is what ORM row proxies, MobX/Vue reactive objects read
  // outside their scope, and detached DOM nodes all do.
  // `degrades` = the value is unserializable in EVERY environment, so the captured message must show the
  // placeholder. Deep nesting is deliberately not in that set: whether `JSON.stringify` overflows depends
  // on the stack the host happens to give it, and it did not overflow under the mutation-test runner even
  // though it does under vitest. Asserting the placeholder for it made the test environment-dependent.
  // What holds everywhere — and is the property that matters — is that nothing escapes and the app's own
  // call still goes through.
  const hostileValues: ReadonlyArray<[string, unknown, boolean]> = [
    [
      'a getter that throws',
      {
        get boom(): string {
          throw new Error('getter exploded');
        },
      },
      true,
    ],
    [
      'a toJSON that throws',
      {
        toJSON(): never {
          throw new Error('toJSON exploded');
        },
      },
      true,
    ],
    [
      'a Proxy whose traps throw',
      new Proxy(
        {},
        {
          ownKeys(): never {
            throw new Error('trap exploded');
          },
        },
      ),
      true,
    ],
    [
      'an object nested past the stringify recursion limit',
      (() => {
        let node: Record<string, unknown> = {};
        const root = node;
        for (let i = 0; i < 20000; i++) {
          const next: Record<string, unknown> = {};
          node.n = next;
          node = next;
        }
        return root;
      })(),
      false,
    ],
  ];

  for (const [label, value, degrades] of hostileValues) {
    it(`does not throw into the caller, and still forwards, for ${label}`, () => {
      const f = fake();
      const ic = createConsoleInterceptor({ now: () => 1 });
      const logs: LogEvent[] = [];
      ic.on('log', (e) => logs.push(e));

      expect(() => con().log(value)).not.toThrow();
      // The passthrough is the half a bare `finally` silently skipped: the app's own output.
      expect(f.calls).toEqual([{ method: 'log', args: [value] }]);
      // And capture still happened, rather than being dropped entirely.
      expect(logs).toHaveLength(1);
      if (degrades) {
        expect(logs[0]?.message).toContain('[Unserializable]');
      }
    });
  }

  it('survives an injected formatter that throws', () => {
    // `format` is a public option — the whole point of the seam is that a platform swaps in its own
    // (node passes `util.format`). A formatter is arbitrary code, so it can throw, and when it did the
    // exception escaped into the application's `console.log` and the passthrough never ran. Making the
    // default stringifier total fixed the common cause; it cannot fix an injected one.
    const f = fake();
    const ic = createConsoleInterceptor({
      now: () => 1,
      format: () => {
        throw new Error('formatter exploded');
      },
    });
    const logs: LogEvent[] = [];
    ic.on('log', (e) => logs.push(e));

    expect(() => con().log('hi')).not.toThrow();
    expect(f.calls).toEqual([{ method: 'log', args: ['hi'] }]);
    // Capture is lost for this line — there is no message to record — but the application is untouched,
    // which is the trade this guard exists to make.
    expect(logs).toHaveLength(0);

    // And the guard is not left set: the next line is captured normally.
    con().log('after');
    expect(f.calls).toHaveLength(2);
  });

  it('keeps forwarding after a hostile argument — the patch is not left wedged', () => {
    const f = fake();
    const ic = createConsoleInterceptor({ now: () => 1 });
    const logs: LogEvent[] = [];
    ic.on('log', (e) => logs.push(e));

    con().log({
      get boom(): string {
        throw new Error('getter exploded');
      },
    });
    con().log('after');

    // The re-entrancy guard is cleared in `finally`, so a throw must not strand it — otherwise every
    // later log in the process is silently dropped from capture.
    expect(f.calls).toHaveLength(2);
    expect(logs).toHaveLength(2);
    expect(logs[1]?.message).toBe('after');
  });
});

describe('createConsoleInterceptor — capture (fires the "log" stage)', () => {
  it('fires a LogEvent (mapped level, source "console", formatted message, clock timestamp)', () => {
    fake();
    const ic = createConsoleInterceptor({ now: () => 123 });
    const logs: LogEvent[] = [];
    ic.on('log', (e) => logs.push(e)); // subscribing activates + patches console
    con().error('boom', { a: 1 });
    expect(logs).toEqual([
      { timestamp: 123, level: 'error', source: 'console', message: 'boom {"a":1}' },
    ]);
  });

  it('maps each console method to its default level', () => {
    fake();
    const ic = createConsoleInterceptor({ now: () => 1 });
    const logs: LogEvent[] = [];
    ic.on('log', (e) => logs.push(e));
    con().log('a');
    con().info('b');
    con().debug('c');
    con().warn('d');
    con().error('e');
    expect(logs.map((l) => l.level)).toEqual(['info', 'info', 'debug', 'warning', 'error']);
  });

  it('passes the call through to the original console (app behavior preserved)', () => {
    const { calls } = fake();
    const ic = createConsoleInterceptor();
    ic.on('log', () => {});
    con().warn('hi', 1);
    expect(calls).toEqual([{ method: 'warn', args: ['hi', 1] }]);
  });

  it('honors an injected formatter', () => {
    fake();
    const format: ConsoleInterceptorOptions['format'] = (args) => `<${args.length}>`;
    const ic = createConsoleInterceptor({ now: () => 1, format });
    const logs: LogEvent[] = [];
    ic.on('log', (e) => logs.push(e));
    con().log('a', 'b', 'c');
    expect(logs[0]?.message).toBe('<3>');
  });

  it('honors injected level mappings (and only patches the listed methods)', () => {
    const { calls } = fake();
    const ic = createConsoleInterceptor({ now: () => 1, levels: { error: 'verbose' } });
    const logs: LogEvent[] = [];
    ic.on('log', (e) => logs.push(e));
    con().error('x');
    con().log('y'); // not in the custom levels → not captured, but still works
    expect(logs).toEqual([{ timestamp: 1, level: 'verbose', source: 'console', message: 'x' }]);
    expect(calls).toContainEqual({ method: 'log', args: ['y'] });
  });

  it('skips a configured method that is absent from the runtime console', () => {
    fake(); // fake console has no "trace"
    const ic = createConsoleInterceptor({ now: () => 1, levels: { trace: 'debug' } });
    const logs: LogEvent[] = [];
    expect(() => ic.on('log', (e) => logs.push(e))).not.toThrow();
    expect((con() as unknown as Record<string, unknown>).trace).toBeUndefined(); // not patched in
    expect(logs).toEqual([]);
  });

  it('does not re-emit when a log subscriber itself logs (re-entrancy guard)', () => {
    fake();
    const ic = createConsoleInterceptor({ now: () => 1 });
    const seen: LogEvent[] = [];
    ic.on('log', (e) => {
      seen.push(e);
      con().log('from inside a subscriber'); // would recurse without the guard
    });
    con().error('outer');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.message).toBe('outer');
  });
});

describe('createConsoleInterceptor — activation', () => {
  it('patches console on the first subscriber and restores it on the last unsubscribe', () => {
    const { calls } = fake();
    const ic = createConsoleInterceptor({ now: () => 1 });
    const logs: LogEvent[] = [];
    const originalLog = con().log;
    const off = ic.on('log', (e) => logs.push(e));
    expect(con().log).not.toBe(originalLog); // patched (wrapper installed)
    con().log('active');
    expect(logs).toHaveLength(1); // captured while active
    off(); // last subscriber gone → deactivate → restore console
    expect(con().log).toBe(originalLog); // the original method is restored, not left wrapped
    con().log('after');
    expect(logs).toHaveLength(1); // not captured after restore
    expect(calls).toEqual([
      { method: 'log', args: ['active'] },
      { method: 'log', args: ['after'] },
    ]); // both passed through to the original
  });

  it('explicit start() activates without a subscriber; a later subscriber receives events', () => {
    fake();
    const ic = createConsoleInterceptor({ now: () => 5 });
    ic.start(); // active + patched, no subscriber yet
    con().warn('early'); // emitted to nobody (fine)
    const logs: LogEvent[] = [];
    ic.on('log', (e) => logs.push(e));
    con().warn('later');
    expect(logs).toEqual([{ timestamp: 5, level: 'warning', source: 'console', message: 'later' }]);
    ic.stop();
  });
});

// console.trace() default level + stack capture. `trace` is deliberately absent from CONSOLE_METHODS/
// installFakeConsole (a pre-existing test proves the interceptor skips a configured method the runtime
// console lacks), so these tests build their own fake console carrying a `trace` method.
function installFakeConsoleWithTrace() {
  const calls: RecordedCall[] = [];
  const real = (globalThis as unknown as { console: unknown }).console;
  const f: Record<string, (...args: unknown[]) => void> = {};
  for (const method of [...CONSOLE_METHODS, 'trace']) {
    f[method] = (...args: unknown[]) => calls.push({ method, args });
  }
  (globalThis as unknown as { console: unknown }).console = f;
  return { calls, restore: () => ((globalThis as unknown as { console: unknown }).console = real) };
}
const traceFake = () => {
  const f = installFakeConsoleWithTrace();
  restores.push(f.restore);
  return f;
};
const traceCon = () =>
  (globalThis as unknown as { console: FakeConsole & { trace: (...a: unknown[]) => void } })
    .console;

describe('createConsoleInterceptor — console.trace()', () => {
  it('is captured by DEFAULT (no options) at level "verbose"', () => {
    // Grounding for "verbose": the viewer maps BOTH "verbose" and "trace" to the same numeric severity
    // (5) in LOG_LEVEL_NAME_TO_NUMBER (viewer/src/app/features/recording/shared/
    // js-sdk-resource-normalize.ts) — "verbose" is the one @bugsee/types#LogLevelName actually declares,
    // so it is the correct captured level for a console.trace() call.
    traceFake();
    const ic = createConsoleInterceptor({ now: () => 1 });
    const logs: LogEvent[] = [];
    ic.on('log', (e) => logs.push(e));
    traceCon().trace('hi');
    expect(logs).toHaveLength(1);
    expect(logs[0]?.level).toBe('verbose');
    expect(logs[0]?.source).toBe('console');
  });

  it('still passes through to the original console.trace (app behavior preserved)', () => {
    const f = traceFake();
    const ic = createConsoleInterceptor({ now: () => 1 });
    ic.on('log', () => {});
    traceCon().trace('hi');
    expect(f.calls).toEqual([{ method: 'trace', args: ['hi'] }]);
  });

  it('appends the caller stack after the formatted message (not just the args)', () => {
    traceFake();
    const ic = createConsoleInterceptor({ now: () => 1 });
    const logs: LogEvent[] = [];
    ic.on('log', (e) => logs.push(e));
    function callSiteMarker() {
      traceCon().trace('hi');
    }
    callSiteMarker();
    const message = logs[0]?.message ?? '';
    expect(message.startsWith('hi\n')).toBe(true);
    // Pin the TOP frame, not merely "some 'at' line and 'callSiteMarker' appear somewhere in the
    // message" — a boundary that fails to trim the interceptor's own wrapper frame would still satisfy
    // a looser assertion (the wrapper frame is `at ... (console-interceptor.ts:...)`, and
    // 'callSiteMarker' would still appear one line further down). Line 2 (index 1, right after the
    // formatted message on line 1) must be the application's real call site.
    expect(message.split('\n')[1]).toMatch(/^ {4}at callSiteMarker \(/);
  });

  it('does NOT append a stack to non-trace methods (regression: no scope creep)', () => {
    traceFake();
    const ic = createConsoleInterceptor({ now: () => 1 });
    const logs: LogEvent[] = [];
    ic.on('log', (e) => logs.push(e));
    traceCon().log('hi');
    expect(logs[0]?.message).toBe('hi');
  });

  it('falls back to the message alone when Error.captureStackTrace is unavailable', () => {
    traceFake();
    const original = (Error as unknown as { captureStackTrace?: unknown }).captureStackTrace;
    delete (Error as unknown as { captureStackTrace?: unknown }).captureStackTrace;
    try {
      const ic = createConsoleInterceptor({ now: () => 1 });
      const logs: LogEvent[] = [];
      ic.on('log', (e) => logs.push(e));
      traceCon().trace('hi');
      expect(logs[0]?.message).toBe('hi');
    } finally {
      (Error as unknown as { captureStackTrace?: unknown }).captureStackTrace = original;
    }
  });

  it('falls back to the message alone when the captured stack has no parseable frames', () => {
    traceFake();
    const original = (Error as unknown as { captureStackTrace?: (t: object, f: unknown) => void })
      .captureStackTrace;
    (
      Error as unknown as { captureStackTrace?: (t: object, f: unknown) => void }
    ).captureStackTrace = (target: { stack?: string }) => {
      target.stack = 'Error';
    };
    try {
      const ic = createConsoleInterceptor({ now: () => 1 });
      const logs: LogEvent[] = [];
      ic.on('log', (e) => logs.push(e));
      traceCon().trace('hi');
      expect(logs[0]?.message).toBe('hi');
    } finally {
      (Error as unknown as { captureStackTrace?: unknown }).captureStackTrace = original;
    }
  });

  it('falls back to the message alone when captureStackTrace leaves .stack undefined', () => {
    traceFake();
    const original = (Error as unknown as { captureStackTrace?: (t: object, f: unknown) => void })
      .captureStackTrace;
    (
      Error as unknown as { captureStackTrace?: (t: object, f: unknown) => void }
    ).captureStackTrace = (target: { stack?: string }) => {
      // A real `new Error()` auto-populates `.stack`, so the mock must explicitly blank it to
      // exercise the `error.stack ?? ''` fallback (not merely leave the call a no-op).
      target.stack = undefined;
    };
    try {
      const ic = createConsoleInterceptor({ now: () => 1 });
      const logs: LogEvent[] = [];
      ic.on('log', (e) => logs.push(e));
      traceCon().trace('hi');
      expect(logs[0]?.message).toBe('hi');
    } finally {
      (Error as unknown as { captureStackTrace?: unknown }).captureStackTrace = original;
    }
  });

  it('does not throw into the caller and still forwards when Error.captureStackTrace itself throws', () => {
    const f = traceFake();
    const original = (Error as unknown as { captureStackTrace?: (t: object, fn: unknown) => void })
      .captureStackTrace;
    (
      Error as unknown as { captureStackTrace?: (t: object, fn: unknown) => void }
    ).captureStackTrace = () => {
      throw new Error('capture exploded');
    };
    try {
      const ic = createConsoleInterceptor({ now: () => 1 });
      const logs: LogEvent[] = [];
      ic.on('log', (e) => logs.push(e));
      expect(() => traceCon().trace('hi')).not.toThrow();
      expect(f.calls).toEqual([{ method: 'trace', args: ['hi'] }]);
      expect(logs[0]?.message).toBe('hi');
    } finally {
      (Error as unknown as { captureStackTrace?: unknown }).captureStackTrace = original;
    }
  });

  it('honors a custom level mapping for trace (overriding the verbose default)', () => {
    traceFake();
    const ic = createConsoleInterceptor({ now: () => 1, levels: { trace: 'debug' } });
    const logs: LogEvent[] = [];
    ic.on('log', (e) => logs.push(e));
    traceCon().trace('hi');
    expect(logs[0]?.level).toBe('debug');
  });
});

// A minimal SpiderMonkey/JavaScriptCore ("fn@loc" or "@loc") stack parser, standing in for the
// browser tier's real dispatching `parseStack` (packages/browser/src/stack.ts) without this package
// taking a dependency on it. Deliberately NOT reused from core: the whole point of these tests is that
// the SEAM accepts an arbitrary caller-supplied parser.
const parseFirefoxSafariStack = (stack: string): StackFrame[] => {
  const frames: StackFrame[] = [];
  for (const raw of stack.split('\n')) {
    const line = raw.trim();
    const at = line.indexOf('@');
    if (at === -1) {
      continue;
    }
    const location = line.slice(at + 1);
    if (location === '') {
      continue;
    }
    const fn = line.slice(0, at);
    const frame: StackFrame = { file: location };
    if (fn !== '') {
      frame.function = fn;
    }
    frames.push(frame);
  }
  return frames;
};

// On Firefox/Safari, `Error.captureStackTrace` exists (the interceptor tries it) but
// `error.stack` comes back in the `fn@loc` dialect, not V8's `at fn (loc)` — so the hardcoded
// `parseV8Stack` silently parses zero frames and the trace is lost. The fix is an injectable
// `stackParser` option (defaulting to today's `parseV8Stack`, so behavior is unchanged when unset).
describe('createConsoleInterceptor — console.trace() stackParser seam', () => {
  // A real Firefox/Safari stack, mocked via the same captureStackTrace seam the other fallback tests
  // above use — the interceptor cannot tell a mocked engine dialect from a real one.
  const FIREFOX_STYLE_STACK =
    'callSiteMarker@https://app.example/app.js:10:5\n@https://app.example/app.js:20:1';

  // A test asserting "with the DEFAULT stackParser, a Firefox/Safari stack yields no frames" was
  // removed here: it is unfalsifiable against the exact bug this seam guards (hardcoding
  // `this.#stackParser = parseV8Stack` regardless of `options.stackParser`) — that mutation leaves
  // the DEFAULT path byte-for-byte identical, so no default-only assertion can ever distinguish
  // "correctly wired ?? fallback" from "hardcoded to the same function". It was also fully redundant
  // with 'falls back to the message alone when the captured stack has no parseable frames' above,
  // which already exercises the same `frames.length === 0` branch. The seam itself — that an
  // INJECTED, non-default parser actually takes effect — is what the next test proves, and it is the
  // only shape of test that can: it was run against the hardcode mutation (`this.#stackParser =
  // parseV8Stack;` unconditionally) and failed red, while the removed test stayed green.
  it('honors an injected stackParser, recovering a Firefox/Safari "fn@loc" stack the default V8-only parser would lose', () => {
    traceFake();
    const original = (Error as unknown as { captureStackTrace?: (t: object, f: unknown) => void })
      .captureStackTrace;
    (
      Error as unknown as { captureStackTrace?: (t: object, f: unknown) => void }
    ).captureStackTrace = (target: { stack?: string }) => {
      target.stack = FIREFOX_STYLE_STACK;
    };
    try {
      const ic = createConsoleInterceptor({ now: () => 1, stackParser: parseFirefoxSafariStack });
      const logs: LogEvent[] = [];
      ic.on('log', (e) => logs.push(e));
      traceCon().trace('hi');
      const message = logs[0]?.message ?? '';
      expect(message.startsWith('hi\n')).toBe(true);
      expect(message.split('\n')[1]).toContain('callSiteMarker');
      expect(message.split('\n')[2]).toContain('app.js:20:1');
    } finally {
      (Error as unknown as { captureStackTrace?: unknown }).captureStackTrace = original;
    }
  });

  it("still parses a V8-style stack when the injected stackParser is explicitly core's own parseV8Stack (both dialects covered by the same seam)", () => {
    traceFake();
    const ic = createConsoleInterceptor({ now: () => 1, stackParser: parseV8Stack });
    const logs: LogEvent[] = [];
    ic.on('log', (e) => logs.push(e));
    function callSiteMarker() {
      traceCon().trace('hi');
    }
    callSiteMarker();
    const message = logs[0]?.message ?? '';
    expect(message.startsWith('hi\n')).toBe(true);
    expect(message.split('\n')[1]).toMatch(/^ {4}at callSiteMarker \(/);
  });
});

describe('createConsoleInterceptor — no console in the runtime', () => {
  it('activation is a safe no-op when globalThis has no console', () => {
    const slot = globalThis as unknown as { console?: unknown };
    const real = slot.console;
    slot.console = undefined;
    try {
      const ic = createConsoleInterceptor();
      const logs: LogEvent[] = [];
      expect(() => {
        const off = ic.on('log', (e) => logs.push(e)); // activate (no console to patch)
        ic.start();
        ic.stop();
        off(); // last subscriber gone → deactivate with no console to restore
      }).not.toThrow();
      expect(logs).toEqual([]);
    } finally {
      slot.console = real;
    }
  });
});

// The wrapper calls the original console method from ONE place: what it throws for the application (node's `util.inspect` refusing a
// hostile argument) is raised right there, above the application's call. That place is the SDK's, never the grouping location.
describe('createConsoleInterceptor: the wrapper is never the user frame', () => {
  it("a console method that throws: the wrapper's frame is not the user's, the application call right under it is; the probe logs nothing", () => {
    const { calls } = fake();
    con().warn = function nativeWarn(): never {
      throw new TypeError('Cannot convert a Symbol value to a string');
    };
    const format = vi.fn((args: readonly unknown[]) => args.join(' '));
    const ic = createConsoleInterceptor({ now: () => 1, format });
    const logs: LogEvent[] = [];
    ic.on('log', (e) => logs.push(e));
    expect(logs).toEqual([]); // the probe taken on activation is never heard,
    expect(format).not.toHaveBeenCalled(); // nor formatted (an injected formatter is the application's code)
    let caught: unknown;
    function appLogs(): void {
      try {
        con().warn('hostile');
      } catch (error) {
        caught = error;
      }
    }
    appLogs();
    expect(caught).toBeInstanceOf(TypeError);
    expect(logs.map((l) => l.message)).toEqual(['hostile']); // the application's call is captured as ever
    expect(calls).toEqual([]);
    const frames = (buildCrashJson(caught, { parseStack: parseV8Stack }) as CrashJson).exception
      .frames;
    const shown = JSON.stringify(frames);
    const wrapper = frames.findIndex((f) => /console-interceptor\.ts/.test(f.trace));
    expect(wrapper, shown).toBeGreaterThan(0); // never vacuous: the wrapper IS on the stack, under the original
    expect(frames[wrapper]?.user, shown).toBe(false);
    expect(frames.slice(wrapper).find((f) => f.user === true)?.data?.member, shown).toBe('appLogs');
  });
});

describe('createConsoleInterceptor: an inert wrapper (released, left under a page library) keeps its frame registered (#757)', () => {
  it('the first user frame of what the original throws is the page library, never the SDK wrapper', () => {
    fake();
    con().warn = function nativeWarn(): never {
      throw new TypeError('Cannot convert a Symbol value to a string');
    };
    const ic = createConsoleInterceptor({ now: () => 1 });
    const off = ic.on('log', () => undefined);
    const ours = con().warn;
    con().warn = function pageWarn(...args: unknown[]): void {
      ours(...args);
    };
    off(); // released: the page library's wrapper stays installed over the inert one
    let caught: unknown;
    try {
      con().warn('hostile');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TypeError);
    const frames = (buildCrashJson(caught, { parseStack: parseV8Stack }) as CrashJson).exception
      .frames;
    const shown = JSON.stringify(frames);
    const wrapper = frames.findIndex((f) => /console-interceptor\.ts/.test(f.trace));
    expect(wrapper, shown).toBeGreaterThan(0); // never vacuous: the inert wrapper IS on the stack
    expect(frames[wrapper]?.user, shown).toBe(false);
    expect(frames.slice(wrapper).find((f) => f.user === true)?.data?.member, shown).toContain(
      'pageWarn',
    );
  });
});

describe('formatConsoleArgs: an Error argument is scrubbed like a crash stack (#700)', () => {
  const R = 'data:%3Credacted%3E';
  const dataStack = [
    'Error: boom',
    '    at boom (data:text/javascript,const token = "SECRET";',
    "export function boom(){ throw new Error('boom') }:2:35)",
    '    at main (/app/index.js:10:5)',
  ].join('\n');

  it('drops a data: module body from the stack of an Error', () => {
    const err = new Error('boom');
    err.stack = dataStack;
    const out = formatConsoleArgs([err]);
    expect(out).not.toContain('SECRET');
    expect(out).toContain('at main (/app/index.js:10:5)');
    expect(out).toContain(R);
  });

  it('redacts URL credentials and query secrets in frame locations', () => {
    const err = Object.assign(new Error('x'), {
      stack:
        'Error: x\n    at f (https://user:pw123@cdn.example.com/a.js?token=SECRETVALUE&v=1:3:4)',
    });
    const out = formatConsoleArgs([err]);
    expect(out).not.toContain('pw123');
    expect(out).not.toContain('SECRETVALUE');
    expect(out).toContain('cdn.example.com');
  });

  it('scrubs an error-like of another realm too, and leaves plain strings untouched', () => {
    const out = formatConsoleArgs([
      'keep ?token=abc',
      { message: 'm', stack: 'Error: m\n    at f (https://h.example/a.js?token=SECRETVALUE:1:1)' },
    ]);
    expect(out).not.toContain('SECRETVALUE');
    expect(out.startsWith('keep ?token=abc ')).toBe(true);
  });

  it('is scrubbed before any cut and fails closed past the input bound', () => {
    const err = Object.assign(new Error('big'), {
      stack: `Error: big\n    at f (data:text/javascript,SECRET\n${'x'.repeat(SCRUB_INPUT_LIMIT)}`,
    });
    const out = formatConsoleArgs([err]);
    expect(out).not.toContain('SECRET');
    expect(out.length).toBeLessThan(SCRUB_INPUT_LIMIT);
  });

  it('reads only SCRUB_INPUT_LIMIT characters of the stack (the bound itself, not just the scrub)', () => {
    const frame = '    at f (/app/a.js:1:1)';
    const err = Object.assign(new Error('long'), {
      stack: `Error: long\n${frame}\n${'    at g (/app/b.js:2:2)\n'.repeat(SCRUB_INPUT_LIMIT / 20)}    at BEYOND (/app/c.js:3:3)`,
    });
    const out = formatConsoleArgs([err]);
    expect(out.startsWith(`Error: long\n${frame}`)).toBe(true);
    expect(out.length).toBeLessThanOrEqual(SCRUB_INPUT_LIMIT);
    expect(out).not.toContain('BEYOND');
  });

  it('scrubs a frame deep in a long stack, and keeps it (the whole stack is read, not a prefix)', () => {
    const filler = '    at g (/app/b.js:2:2)\n'.repeat(300);
    const err = Object.assign(new Error('deep'), {
      stack: `Error: deep\n${filler}    at h (https://user:pw123@h.test/a.js?token=SECRETVALUE:1:1)`,
    });
    const out = formatConsoleArgs([err]);
    expect(out).toContain('h.test');
    expect(out).not.toContain('pw123');
    expect(out).not.toContain('SECRETVALUE');
    expect(out.length).toBeGreaterThan(5000);
  });

  it('reaches the emitted log entry through the console wrapper', () => {
    const f = fake();
    const seen: LogEvent[] = [];
    const i = createConsoleInterceptor();
    i.on('log', (e) => seen.push(e));
    i.start();
    const err = Object.assign(new Error('x'), { stack: dataStack });
    con().error(err);
    expect(seen[0]?.message).not.toContain('SECRET');
    expect(f.calls[0]?.args[0]).toBe(err);
    i.stop();
  });
});

describe('formatConsoleArgs: stack-shaped strings and nested errors are scrubbed (#707)', () => {
  const R = 'data:%3Credacted%3E';
  const v8 = [
    'Error: boom',
    '    at boom (data:text/javascript,const token = "SECRET";',
    "export function boom(){ throw new Error('boom') }:2:35)",
    '    at main (https://user:pw123@h.example/app.js?token=QSECRET:10:5)',
  ].join('\n');
  const firefox = [
    'boom@https://user:pw123@h.example/app.js?token=QSECRET:3:9',
    'main@data:text/javascript,const token = "SECRET";:2:7',
    '@https://h.example/app.js:10:5',
  ].join('\n');
  const safari = [
    'boom@https://user:pw123@h.example/app.js?token=QSECRET:3:9',
    'global code@https://h.example/app.js:10:5',
  ].join('\n');

  const clean = (out: string) => {
    expect(out).not.toContain('pw123');
    expect(out).not.toContain('QSECRET');
    expect(out).not.toContain('SECRET"');
  };

  it('console.error(err.stack) on V8: the string is scrubbed like the Error is', () => {
    const out = formatConsoleArgs([v8]);
    clean(out);
    expect(out).toContain(R);
    expect(out).toContain('h.example');
    expect(out.startsWith('Error: boom\n')).toBe(true);
    const err = Object.assign(new Error('boom'), { stack: v8 });
    expect(out).toBe(formatConsoleArgs([err]));
  });

  it('console.error(err.stack) on Firefox', () => {
    const out = formatConsoleArgs([firefox]);
    clean(out);
    expect(out).toContain('@https://h.example/app.js:10:5');
  });

  it('console.error(err.stack) on Safari', () => {
    const out = formatConsoleArgs([safari]);
    clean(out);
    expect(out).toContain('global code@https://h.example/app.js:10:5');
  });

  it('a message line before a stack string is kept', () => {
    const out = formatConsoleArgs([`Failed: ${v8}`]);
    clean(out);
    expect(out.startsWith('Failed: Error: boom\n')).toBe(true);
  });

  it('only the stack argument of several is rewritten', () => {
    expect(formatConsoleArgs(['a ?token=keep', v8, 'b'])).toBe(
      `a ?token=keep ${formatConsoleArgs([v8])} b`,
    );
  });

  it('{ stack } nested in an object: the stack value is scrubbed, its siblings untouched', () => {
    const out = formatConsoleArgs([{ id: 7, note: 'see ?token=keep', stack: v8 }]);
    clean(out);
    expect(out).toContain('"id":7');
    expect(out).toContain('"note":"see ?token=keep"');
    expect(JSON.parse(out).stack).toContain(R);
  });

  it('{ err } with a real Error nested: its scrubbed stack, not `{}`', () => {
    const err = Object.assign(new Error('boom'), { stack: v8 });
    const out = formatConsoleArgs([{ err }]);
    clean(out);
    expect(JSON.parse(out)).toEqual({ err: formatConsoleArgs([err]) });
  });

  it('an Error nested in an array and deeper in objects', () => {
    const err = Object.assign(new Error('boom'), { stack: v8 });
    const out = formatConsoleArgs([{ a: [{ b: err }] }, [err]]);
    clean(out);
    expect(out).toContain('"a":[{"b":"Error: boom');
  });

  it('a nested Error with no stack is still serialized as JSON, as before', () => {
    const err = Object.assign(new Error('only'), { stack: undefined });
    expect(formatConsoleArgs([{ err }])).toBe('{"err":{}}');
  });

  it('a nested stack-shaped string in an array, and a Firefox stack in an object', () => {
    const out = formatConsoleArgs([[firefox], { trace: safari }]);
    clean(out);
  });

  it('keeps unscrubbed ordinary nested strings and non-string values exactly', () => {
    const value = { url: 'https://h.example/a?token=abc', n: 1, ok: true, nil: null, list: ['x'] };
    expect(formatConsoleArgs([value])).toBe(JSON.stringify(value));
  });

  it('does not rewrite a normal message holding a URL (string or nested)', () => {
    const line = 'GET https://user:pw@h.example/a?token=abc 200 at 10:30:45';
    expect(formatConsoleArgs([line])).toBe(line);
    expect(formatConsoleArgs([{ line }])).toBe(JSON.stringify({ line }));
  });

  it('does not rewrite `@` / `:line:col`-looking text that is not a frame', () => {
    for (const text of [
      'mail bob@example.com:80:90 now',
      'contact: bob@example.com/a?token=abc:1:2 please',
      'at foo (12:34:56)',
      'ssh git@github.com:org/repo.git?token=abc',
    ]) {
      expect(formatConsoleArgs([text])).toBe(text);
      expect(formatConsoleArgs([{ text }])).toBe(JSON.stringify({ text }));
    }
  });

  it('keeps a multi-line message with no frame as it is', () => {
    const text = 'step 1\n  at the start\nstep 2: https://h.example/a?token=abc';
    expect(formatConsoleArgs([text])).toBe(text);
  });

  it('fails closed past the input bound for a stack-shaped string too', () => {
    const big = `Error: big\n    at f (data:text/javascript,SECRET\n${'x'.repeat(SCRUB_INPUT_LIMIT)}`;
    const out = formatConsoleArgs([big]);
    expect(out).not.toContain('SECRET');
    expect(out.length).toBeLessThan(SCRUB_INPUT_LIMIT);
  });

  it('a Bun data:, stack string (no media type) is scrubbed', () => {
    const bun = 'Error: x\n    at data:,const token = "SECRET";\nthrow new Error("x"):2:11';
    expect(formatConsoleArgs([bun])).not.toContain('SECRET');
    expect(formatConsoleArgs([{ stack: bun }])).not.toContain('SECRET');
  });

  it('a firefox frame after a message line with spaces is scrubbed', () => {
    const out = formatConsoleArgs([
      'Failed: x y\nf@https://u:pw123@h.example/a.js?token=QSECRET:1:2',
    ]);
    expect(out).not.toContain('pw123');
    expect(out).not.toContain('QSECRET');
  });

  it('a stack that starts past the scrubber bound is not shipped raw (string or nested)', () => {
    const late = `${'x'.repeat(SCRUB_INPUT_LIMIT)}\nError: x\n    at f (https://u:pw123@h.example/a.js?token=QSECRET:1:2)`;
    for (const out of [formatConsoleArgs([late]), formatConsoleArgs([{ late }])]) {
      expect(out).not.toContain('pw123');
      expect(out).not.toContain('QSECRET');
      expect(out.length).toBeLessThan(SCRUB_INPUT_LIMIT + 100);
    }
  });

  it('a nested plain { message, stack } object keeps its other fields (only a real Error becomes its stack)', () => {
    const shaped = { message: 'm', stack: 'plain text, no frame', code: 7 };
    expect(formatConsoleArgs([{ shaped }])).toBe(JSON.stringify({ shaped }));
  });

  it('a hostile nested value never throws out of the formatter', () => {
    const hostile = {
      get stack(): string {
        throw new Error('getter');
      },
    };
    expect(() => formatConsoleArgs([{ hostile }])).not.toThrow();
  });

  it('reaches the emitted log entry through the console wrapper (string and nested)', () => {
    const f = fake();
    const seen: LogEvent[] = [];
    const i = createConsoleInterceptor();
    i.on('log', (e) => seen.push(e));
    i.start();
    con().error(v8);
    con().log({ err: Object.assign(new Error('x'), { stack: v8 }) });
    clean(seen[0]?.message ?? '');
    clean(seen[1]?.message ?? '');
    expect(f.calls[0]?.args[0]).toBe(v8);
    i.stop();
  });
});

describe('formatConsoleArgs: stack text in other layouts is scrubbed (#711)', () => {
  const url = 'https://user:pw123@h.example/app.js?token=QSECRET';
  const stack = [
    'Error: boom',
    `    at boom (${url}:3:9)`,
    '    at main (https://h.example/app.js:10:5)',
  ].join('\n');
  const clean = (out: string) => {
    expect(out).not.toContain('pw123');
    expect(out).not.toContain('QSECRET');
  };

  it('a JSON-escaped stack (console.log(JSON.stringify(err.stack))), as a string and nested', () => {
    const escaped = JSON.stringify(stack);
    clean(formatConsoleArgs([escaped]));
    expect(formatConsoleArgs([escaped]).startsWith('"Error: boom\\n    at boom (')).toBe(true);
    clean(formatConsoleArgs([{ s: escaped }, [escaped]]));
    clean(formatConsoleArgs([JSON.stringify({ stack })]));
  });

  it('a logger-prefixed stack and a flattened one', () => {
    clean(formatConsoleArgs([`[ERROR] 12:00:01    at boom (${url}:3:9)`]));
    clean(formatConsoleArgs([`Error: boom at boom (${url}:3:9) at main (/app/a.js:1:2)`]));
    clean(formatConsoleArgs([{ line: `[ERROR] 12:00:01    at boom (${url}:3:9)` }]));
  });

  it('ordinary text with a literal `\\n`, an indent or `at` words stays byte-identical, string and nested', () => {
    for (const text of [
      'a\\nb\\nc',
      '{"a":"x\\ny","at":"home","url":"https://h.example/a?token=abc"}',
      'look at that, at the end, at 10:30:45',
      '[app]    at the end of the day',
      'stopped at f (/a.js:1:2)',
    ]) {
      expect(formatConsoleArgs([text])).toBe(text);
      expect(formatConsoleArgs([{ text }])).toBe(JSON.stringify({ text }));
    }
  });
});

describe('formatConsoleArgs: stack text in other layouts past the scrubber bound (#711)', () => {
  const url = 'https://user:pw123@h.example/app.js?token=QSECRET';
  const pad = 'y'.repeat(SCRUB_INPUT_LIMIT + 100);
  const clean = (out: string) => {
    expect(out).not.toContain('pw123');
    expect(out).not.toContain('QSECRET');
  };

  it('a flattened, prefixed or escaped stack followed by more than the bound is cut and scrubbed', () => {
    for (const text of [
      `Error: x at f (${url}:1:2) at g (https://h.example/b.js:3:4)\n${pad}`,
      `[app]    at f (${url}:1:2)\n[app]    at g (https://h.example/b.js:3:4)\n${pad}`,
      `Error: x\\n    at f (${url}:1:2)\\n    at g (https://h.example/b.js:3:4)\\n${pad}`,
    ]) {
      for (const out of [formatConsoleArgs([text]), formatConsoleArgs([{ text }])]) {
        clean(out);
        expect(out.length).toBeLessThan(SCRUB_INPUT_LIMIT);
        expect(out).toContain('h.example/b.js');
      }
    }
  });

  it('a frame the bound cuts through is dropped, not shipped as a prefix', () => {
    const frames = ' at f (https://h.example/a.js:1:2) at g (https://h.example/b.js:3:4)';
    const last = ' at h (https://user:pw123@h.example/c.js?token=QSECRET:5:6)';
    // the bound falls inside `https://us|er:pw123`
    const keep = last.indexOf('user') - 2;
    const text = `${'m'.repeat(SCRUB_INPUT_LIMIT - frames.length - keep)}${frames}${last}`;
    const out = formatConsoleArgs([text]);
    expect(out).not.toContain('user');
    expect(out).not.toContain('pw123');
    expect(out).not.toContain('QSECRET');
    expect(out.endsWith('https://h.example/b.js:3:4)')).toBe(true);
  });

  it('plain text past the bound still takes the bounded scrubber (unchanged)', () => {
    const text = `${'x'.repeat(SCRUB_INPUT_LIMIT + 10)}`;
    expect(formatConsoleArgs([text]).length).toBe(SCRUB_INPUT_LIMIT);
  });
});

describe('formatConsoleArgs: a nested Error keeps its cause, members and extras (#711)', () => {
  const url = 'https://user:pw123@h.example/app.js?token=QSECRET';
  const withStack = (message: string, extra: object = {}) =>
    Object.assign(new Error(message), {
      stack: `Error: ${message}\n    at f (${url}:3:9)`,
      ...extra,
    });
  const clean = (out: string) => {
    expect(out).not.toContain('pw123');
    expect(out).not.toContain('QSECRET');
  };

  it('an Error with nothing else stays its scrubbed stack string (the #707 shape)', () => {
    const err = withStack('plain');
    expect(JSON.parse(formatConsoleArgs([{ err }]))).toEqual({ err: formatConsoleArgs([err]) });
  });

  it('an own enumerable name / message the stack already shows is no extra (the custom-Error idiom stays the stack string)', () => {
    const named = Object.assign(new Error('bad'), {
      stack: 'ValidationError: bad\n    at f (/a.js:1:2)',
    });
    named.name = 'ValidationError';
    Object.defineProperty(named, 'name', { value: 'ValidationError', enumerable: true });
    Object.defineProperty(named, 'message', { value: 'bad', enumerable: true });
    expect(JSON.parse(formatConsoleArgs([{ named }]))).toEqual({
      named: 'ValidationError: bad\n    at f (/a.js:1:2)',
    });
  });

  it('a name / message the stack does not show is kept as an extra', () => {
    const odd = Object.assign(new Error('x'), {
      stack: 'Error: x\n    at f (/a.js:1:2)',
      name: 'Renamed',
    });
    Object.defineProperty(odd, 'message', { value: 'later', enumerable: true });
    const shown = JSON.parse(formatConsoleArgs([{ odd }])).odd;
    expect(shown.name).toBe('Renamed');
    expect(shown.message).toBe('later');
  });

  it('a non-string name is kept as an extra (even when the stack text holds its digits)', () => {
    const e = Object.assign(new Error('x'), {
      stack: 'Error: x7\n    at f (/a.js:1:2)',
      name: 7 as unknown as string,
    });
    expect(JSON.parse(formatConsoleArgs([{ e }])).e.name).toBe(7);
  });

  it('only name / message are folded into the stack: another extra the stack happens to hold stays', () => {
    const e = Object.assign(new Error('boom'), {
      stack: 'Error: boom\n    at f (/a.js:1:2)',
      code: 'boom',
    });
    expect(JSON.parse(formatConsoleArgs([{ e }])).e.code).toBe('boom');
  });

  it('a stackless Error keeps its own enumerable name', () => {
    const e = Object.assign(new Error('m'), { stack: undefined, name: 'Named' });
    expect(JSON.parse(formatConsoleArgs([{ e }])).e.name).toBe('Named');
  });

  it('own enumerable extras are kept, scrubbed, next to the stack', () => {
    const err = withStack('boom', { code: 'E_BOOM', status: 502, target: 'host-a' });
    const out = formatConsoleArgs([{ err }]);
    clean(out);
    const shown = JSON.parse(out).err;
    expect(shown.code).toBe('E_BOOM');
    expect(shown.status).toBe(502);
    expect(shown.stack).toBe(formatConsoleArgs([err]));
    expect(Object.keys(shown)).toEqual(['stack', 'code', 'status', 'target']);
  });

  it('a stack-shaped extra is scrubbed too', () => {
    const err = withStack('boom', { trace: `Error: y\n    at g (${url}:1:1)` });
    clean(formatConsoleArgs([{ err }]));
  });

  it('keeps the cause chain, each stack scrubbed', () => {
    const inner = withStack('inner', { code: 1 });
    const mid = withStack('mid');
    (mid as { cause?: unknown }).cause = inner;
    const outer = new Error('outer', { cause: mid });
    outer.stack = `Error: outer\n    at o (${url}:5:5)`;
    const out = formatConsoleArgs([{ outer }]);
    clean(out);
    const shown = JSON.parse(out).outer;
    expect(shown.stack).toContain('Error: outer');
    expect(shown.cause.cause.code).toBe(1);
    expect(shown.cause.cause.stack).toContain('Error: inner');
    expect(shown.cause.stack).toContain('Error: mid');
  });

  it('a non-Error cause is kept, and a string cause that is a stack is scrubbed', () => {
    const a = new Error('a', { cause: 'plain reason' });
    const b = new Error('b', { cause: { why: `Error: z\n    at g (${url}:1:1)` } });
    const c = new Error('c', { cause: 7 });
    for (const e of [a, b, c]) e.stack = `Error: ${e.message}\n    at f (/a.js:1:1)`;
    const out = formatConsoleArgs([[a, b, c]]);
    clean(out);
    const shown = JSON.parse(out);
    expect(shown[0].cause).toBe('plain reason');
    expect(shown[1].cause.why).toContain('Error: z');
    expect(shown[2].cause).toBe(7);
  });

  it('an AggregateError keeps its members (bounded), Error or not', () => {
    const members = Array.from({ length: 12 }, (_, i) => withStack(`m${i}`));
    const agg = new AggregateError([...members, 'text'], 'many');
    agg.stack = `AggregateError: many\n    at p (${url}:1:1)`;
    const out = formatConsoleArgs([{ agg }]);
    clean(out);
    const shown = JSON.parse(out).agg;
    expect(shown.errors).toHaveLength(10);
    expect(shown.errors[0]).toContain('Error: m0');
    const small = new AggregateError([new Error('x'), 'text', 4], 'few');
    small.stack = 'AggregateError: few';
    expect(JSON.parse(formatConsoleArgs([{ small }])).small.errors).toEqual([
      expect.stringContaining('x'),
      'text',
      4,
    ]);
  });

  it('`errors` on an ordinary Error is its own enumerable extra, listed as one', () => {
    const err = withStack('v', { errors: ['a', 'b'] });
    expect(JSON.parse(formatConsoleArgs([{ err }])).err.errors).toEqual(['a', 'b']);
  });

  it('a self-referencing cause, a cycle of causes and an error that holds itself', () => {
    const self = withStack('self');
    (self as { cause?: unknown }).cause = self;
    expect(JSON.parse(formatConsoleArgs([{ self }])).self.cause).toBe('[Circular]');
    const a = withStack('a');
    const b = withStack('b');
    (a as { cause?: unknown }).cause = b;
    (b as { cause?: unknown }).cause = a;
    const shown = JSON.parse(formatConsoleArgs([{ a }])).a;
    expect(shown.cause.cause).toBe('[Circular]');
    const holder = withStack('holder') as Error & { me?: unknown; ctx?: unknown };
    holder.me = holder;
    holder.ctx = { holder };
    const shownHolder = JSON.parse(formatConsoleArgs([{ holder }])).holder;
    expect(shownHolder.me).toBe('[Circular]');
    expect(shownHolder.ctx.holder.me).toBe('[Circular]');
    expect(shownHolder.ctx.holder.ctx).toBe('[Circular]');
  });

  it('the same Error twice as siblings is not a cycle', () => {
    const err = withStack('twice');
    const shown = JSON.parse(formatConsoleArgs([{ a: err, b: [err, err] }]));
    expect(shown.a).toContain('Error: twice');
    expect(shown.b).toEqual([shown.a, shown.a]);
  });

  it('bounds the cause depth: past it an error is its name and message, with no frames', () => {
    let tail: Error = withStack('level0');
    for (let i = 1; i <= 8; i++) {
      const next = withStack(`level${i}`);
      (next as { cause?: unknown }).cause = tail;
      tail = next;
    }
    const out = formatConsoleArgs([{ tail }]);
    clean(out);
    let shown = JSON.parse(out).tail;
    let depth = 0;
    while (typeof shown === 'object') {
      shown = shown.cause;
      depth++;
    }
    expect(depth).toBe(5);
    expect(shown).toMatch(/^Error: level\d$/);
  });

  it('bounds the errors described per argument', () => {
    const many = Array.from({ length: 60 }, (_, i) => withStack(`e${i}`, { code: i }));
    const out = formatConsoleArgs([{ many }]);
    clean(out);
    const shown = JSON.parse(out).many as unknown[];
    expect(shown).toHaveLength(60);
    expect(shown.filter((e) => typeof e === 'object')).toHaveLength(32);
    expect(shown[59]).toBe('Error: e59');
  });

  it('an Error past the count bound, or past the depth bound, still has its message scrubbed (it may hold a stack)', () => {
    const stackText = `Error\n    at f (${url}:1:2)`;
    const many = Array.from({ length: 40 }, () => Object.assign(new Error(stackText), { code: 1 }));
    for (const e of many) e.stack = `Error: m\n    at g (/a.js:1:2)`;
    const out = formatConsoleArgs([{ many }]);
    clean(out);
    expect(JSON.parse(out).many[39]).toContain('Error: Error');
    // past the depth bound
    let tail: Error = withStack('level0');
    for (let i = 1; i <= 8; i++) {
      const next = withStack(`level${i}`);
      (next as { cause?: unknown }).cause = tail;
      tail = next;
    }
    (tail as { cause?: unknown }).cause = undefined;
    const deep = withStack('deepest');
    deep.message = stackText;
    let wrapper: Error = deep;
    for (let i = 0; i < 6; i++) {
      const next = withStack(`w${i}`);
      (next as { cause?: unknown }).cause = wrapper;
      wrapper = next;
    }
    clean(formatConsoleArgs([{ wrapper }]));
  });

  it('the name of a stackless nested Error is scrubbed too when it is shown with its message', () => {
    const bare = Object.assign(new Error('m'), { stack: undefined, code: 1 });
    bare.name = `X\n    at f (${url}:1:2)`;
    clean(formatConsoleArgs([{ bare }]));
  });

  it('an Error stack that reads as no stack in any layout still goes through the bounded scrubber', () => {
    const err = new Error('odd');
    err.stack = `Error: odd\n    at ${url}`;
    clean(formatConsoleArgs([err]));
    clean(formatConsoleArgs([{ err }]));
  });

  it('a message that holds a flattened stack is scrubbed in the Error stack too, alone and beside the same string', () => {
    const flat = `wrapped: Error: x at f (${url}:1:2) at g (https://h.example/b.js?token=QSECRET:3:4)`;
    const e = new Error(flat);
    e.stack = `Error: ${flat}\n    at h (/a.js:1:1)`;
    clean(formatConsoleArgs([e]));
    clean(formatConsoleArgs([{ e }]));
    clean(formatConsoleArgs([{ e, s: e.stack }]));
    clean(formatConsoleArgs([{ s: e.stack, e }]));
  });

  it('bounds the extras per error', () => {
    const extras = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, i]));
    const shown = JSON.parse(formatConsoleArgs([{ err: withStack('wide', extras) }])).err;
    expect(Object.keys(shown)).toHaveLength(1 + 16);
    expect(shown.k15).toBe(15);
    expect(shown.k16).toBeUndefined();
  });

  it('an Error that is an extra of another is described and scrubbed too', () => {
    const err = withStack('outer', { inner: withStack('inner', { code: 2 }) });
    const out = formatConsoleArgs([err, { err }]);
    clean(out);
    expect(JSON.parse(formatConsoleArgs([{ err }])).err.inner.code).toBe(2);
  });

  it('an Error with no stack: extras and cause are still shown; with nothing it is `{}` as before', () => {
    const bare = Object.assign(new Error('bare', { cause: 'why' }), { stack: undefined, code: 9 });
    expect(JSON.parse(formatConsoleArgs([{ bare }])).bare).toEqual({
      message: 'Error: bare',
      code: 9,
      cause: 'why',
    });
    const nothing = Object.assign(new Error('n'), { stack: undefined });
    expect(formatConsoleArgs([{ nothing }])).toBe('{"nothing":{}}');
  });

  it('a hostile Error (throwing getters, a proxy that refuses its keys) never throws out', () => {
    const getter = withStack('g');
    Object.defineProperty(getter, 'boom', {
      enumerable: true,
      get() {
        throw new Error('x');
      },
    });
    Object.defineProperty(getter, 'cause', {
      get() {
        throw new Error('y');
      },
    });
    expect(JSON.parse(formatConsoleArgs([{ getter }])).getter.stack).toContain('Error: g');
    const target = withStack('p');
    const proxied = new Proxy(target, {
      get: (t, key) => (t as unknown as Record<PropertyKey, unknown>)[key],
      ownKeys() {
        throw new Error('no keys');
      },
    });
    expect(JSON.parse(formatConsoleArgs([{ proxied }])).proxied).toContain('Error: p');
    // a revoked-style proxy that hides even its stack falls to the serializer's own totality
    const hidden = new Proxy(withStack('h'), {
      ownKeys() {
        throw new Error('no keys');
      },
    });
    expect(() => JSON.parse(formatConsoleArgs([{ hidden }]))).not.toThrow();
  });

  it('an enumerable `cause` and `stack` are not extras: the cause lands last, the stack is the scrubbed one', () => {
    const err = withStack('order') as Error & { cause?: unknown; code?: number };
    err.cause = 'because';
    err.code = 3;
    Object.defineProperty(err, 'stack', {
      value: `Error: order\n    at f (${url}:3:9)`,
      enumerable: true,
      writable: true,
    });
    const out = formatConsoleArgs([{ err }]);
    clean(out);
    expect(Object.keys(JSON.parse(out).err)).toEqual(['stack', 'code', 'cause']);
  });

  it('an enumerable stack alone does not make an Error an object', () => {
    const err = new Error('lone');
    Object.defineProperty(err, 'stack', {
      value: `Error: lone\n    at f (${url}:3:9)`,
      enumerable: true,
    });
    const shown = JSON.parse(formatConsoleArgs([{ err }])).err;
    expect(typeof shown).toBe('string');
    clean(shown);
  });

  it.each(['extra', 'cause', 'member'])('bounds the depth of a chain held as %s alike', (via) => {
    let tail: Error = withStack('level0');
    for (let i = 1; i <= 8; i++) {
      const next = withStack(`level${i}`);
      if (via === 'extra') (next as unknown as { inner: unknown }).inner = tail;
      else if (via === 'cause') (next as { cause?: unknown }).cause = tail;
      else {
        Object.defineProperty(next, 'name', { value: 'AggregateError' });
        (next as unknown as { errors: unknown }).errors = [tail];
      }
      tail = next;
    }
    let shown = JSON.parse(formatConsoleArgs([{ tail }])).tail;
    let depth = 0;
    const key = via === 'extra' ? 'inner' : via === 'cause' ? 'cause' : 'errors';
    while (typeof shown === 'object') {
      shown = via === 'member' ? shown[key][0] : shown[key];
      depth++;
    }
    expect(depth).toBe(5);
    expect(shown).toMatch(/level\d$/);
  });

  it('the stack a nested Error shows is the one a top-level Error argument shows (scrubbing it again changes nothing)', () => {
    const err = withStack('twice', { code: 1 });
    expect(JSON.parse(formatConsoleArgs([{ err }])).err.stack).toBe(formatConsoleArgs([err]));
  });

  it('a top-level Error argument is unchanged (the stack string alone)', () => {
    const err = withStack('top', { code: 1 });
    const out = formatConsoleArgs([err]);
    clean(out);
    expect(out.startsWith('Error: top\n    at f (https://')).toBe(true);
    expect(out).not.toContain('E_');
  });
});

describe('formatConsoleArgs: a logged object graph is bounded (#734)', () => {
  it('an axios-style error holding a huge, deep request/response graph yields a bounded line, scrubbed extras intact', () => {
    const deep = (): Record<string, unknown> => {
      let node: Record<string, unknown> = { end: true };
      for (let i = 0; i < 5000; i++) node = { n: node };
      return node;
    };
    const err = Object.assign(new Error('Request failed'), {
      code: 'ERR_BAD_REQUEST',
      config: deep(),
      response: { data: Array.from({ length: 50_000 }, (_, i) => ({ i })) },
    });
    const out = formatConsoleArgs([{ err }]);
    expect(out.length).toBeLessThan(50_000);
    const shown = JSON.parse(out).err;
    expect(shown.code).toBe('ERR_BAD_REQUEST');
    expect(out).toContain('"[Object]"');
    expect(out).toContain('"[Truncated]"');
  });

  it('a small logged object is unchanged', () => {
    expect(formatConsoleArgs([{ a: [1, { b: 2 }] }])).toBe('{"a":[1,{"b":2}]}');
  });
});

describe('createConsoleInterceptor — a page library that wrapped over ours (#757)', () => {
  const make = () => {
    const f = fake();
    const natives = { ...con() };
    let formats = 0;
    const ic = createConsoleInterceptor({
      now: () => 1,
      format: (args) => {
        formats++;
        return args.join(' ');
      },
    });
    // A page library (an analytics SDK, a dev overlay) wraps console.log AFTER the SDK did.
    const pageWraps = () => {
      const ours = con().log;
      const seen: unknown[][] = [];
      const page = (...args: unknown[]) => {
        seen.push(args);
        ours(...args);
      };
      con().log = page;
      return { page, seen };
    };
    return { f, natives, ic, pageWraps, formats: () => formats, resetFormats: () => (formats = 0) };
  };

  it('a release leaves the page wrapper installed for the method it wrapped, and restores the others', () => {
    const { f, natives, ic, pageWraps } = make();
    const off = ic.onAny(() => undefined);
    const { page, seen } = pageWraps();
    off();
    expect(con().log).toBe(page); // not overwritten with the native log
    expect(con().info).toBe(natives.info); // untouched by the page: restored
    expect(con().error).toBe(natives.error);
    con().log('still works');
    expect(seen).toEqual([['still works']]);
    expect(f.calls).toEqual([{ method: 'log', args: ['still works'] }]); // and reaches the native log
  });

  it('what stays installed is inert: no formatting work is done and nothing is emitted while released', () => {
    const { ic, pageWraps, formats, resetFormats } = make();
    const events: string[] = [];
    const off = ic.onAny((_stage, e) => events.push(e.message));
    pageWraps();
    off();
    resetFormats();
    con().log('released');
    expect(formats()).toBe(0);
    expect(events).toEqual([]);
  });

  it('the next activation re-adopts: one call is captured once, and the page wrapper stays installed', () => {
    const { ic, pageWraps } = make();
    const off = ic.onAny(() => undefined);
    const { page } = pageWraps();
    off();
    const events: string[] = [];
    const off2 = ic.onAny((_stage, e) => events.push(e.message));
    expect(con().log).toBe(page); // not wrapped a second time
    con().log('hello');
    expect(events).toEqual(['hello']);
    off2();
    expect(con().log).toBe(page);
  });

  it('a plain off/on/off cycle restores the native console methods every time', () => {
    const { natives, ic } = make();
    for (let i = 0; i < 3; i++) {
      const off = ic.onAny(() => undefined);
      expect(con().log).not.toBe(natives.log);
      off();
      expect(con().log).toBe(natives.log);
      expect(con().error).toBe(natives.error);
    }
  });

  it('when the page unwraps itself the next release restores the native method', () => {
    const { natives, ic, pageWraps } = make();
    const off = ic.onAny(() => undefined);
    const ours = con().log;
    pageWraps();
    off();
    con().log = ours; // the page library removed its wrapper again
    const off2 = ic.onAny(() => undefined);
    expect(con().log).toBe(ours);
    off2();
    expect(con().log).toBe(natives.log);
  });

  it('a console that is absent stays a no-op across cycles', () => {
    const real = (globalThis as unknown as { console: unknown }).console;
    (globalThis as unknown as { console: unknown }).console = undefined;
    try {
      const ic = createConsoleInterceptor();
      ic.onAny(() => undefined)();
      ic.onAny(() => undefined)();
    } finally {
      (globalThis as unknown as { console: unknown }).console = real;
    }
  });
});

describe('console: a wrapper probe taken later (#922)', () => {
  afterEach(() => deferSdkProbes(false));

  it("emits nothing when whoever builds a crash takes it: the phantom call is not the application's", () => {
    const interceptor = createConsoleInterceptor();
    const events: unknown[] = [];
    deferSdkProbes();
    const off = interceptor.on('log', (e) => events.push(e));
    try {
      deferSdkProbes(false);
      buildCrashJson(new Error('x'));
      expect(events).toEqual([]);
    } finally {
      off();
    }
  });
});
