import {
  buildCrashJson,
  type CrashJson,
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
