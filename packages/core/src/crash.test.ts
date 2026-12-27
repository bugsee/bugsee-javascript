import type { EnvironmentEnvelope } from '@bugsee/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyExceptionOptions,
  attachDisplayOnlyContext,
  buildCrashJson,
  type CrashJson,
  composeFrameEnrichers,
  deferSdkProbes,
  describeCauseValue,
  describeSuppressed,
  describeThrown,
  detachDisplayOnlyContext,
  displayOnlyContextOf,
  errorName,
  errorSummary,
  isEngineFile,
  isExtensionFile,
  isOwnExtensionFile,
  isUserFrame,
  markSdkFrames,
  markSdkPatch,
  markSdkWrapper,
  type NativeCrashJson,
  OWN_EXTENSION_ORIGIN,
  probeKey,
  stableFrameFile,
  stackOf,
  stackWithHeader,
  stampCrashProvenance,
  takeDisplayOnlyContext,
  withSuppressed,
} from './crash';
import { detectedReportSignature } from './detected-report-limiter';
import { runInNewContext } from './foreign-realm.test-helper';
import { createReportingRequest } from './reporting';
import { forgetSharedRegistries } from './shared-registry';
import { parseV8Stack, type StackFrame } from './stack';

/** The bit of node's `process` a test uses to watch for unhandled rejections (core's lib types carry no node types). */
interface NodeLikeProcess {
  on(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
  off(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
}

/** A macrotask later (node reports an unhandled rejection by then); core's lib types carry no timers, so it is read off the global. */
const macrotask = (NativePromise: PromiseConstructor): Promise<void> =>
  new NativePromise((resolve) =>
    (globalThis as unknown as { setTimeout: (run: () => void, ms: number) => unknown }).setTimeout(
      resolve,
      20,
    ),
  );

/** `count` wrappers, each calling what it is given from a DIFFERENT place (another line of its own source): probes that never repeat. */
const distinctWrappers = (count: number): Array<(call: () => unknown) => unknown> =>
  Array.from(
    { length: count },
    (_, i) =>
      new Function('call', `${'\n'.repeat(i)}return call();`) as (call: () => unknown) => unknown,
  );

function errorWith(name: string, message: string, stack: string | undefined): Error {
  const e = new Error(message);
  e.name = name;
  e.stack = stack;
  return e;
}

describe('probeKey: what is particular to a probe, its inner stack above the caller of the probe function', () => {
  const v8Outer = (path: string[]) =>
    [
      'Error',
      '    at markSdkWrapper (sdk.js:396:19)',
      '    at install (sdk.js:50:3)',
      ...path,
    ].join('\n');
  const v8Inner = (path: string[]) =>
    [
      'Error',
      '    at thrower (sdk.js:402:19)',
      '    at fetchWrapper (sdk.js:80:7)',
      '    at invoke (sdk.js:51:20)',
      '    at markSdkWrapper (sdk.js:401:9)',
      '    at install (sdk.js:50:3)',
      ...path,
    ].join('\n');
  const above = [
    'Error',
    '    at thrower (sdk.js:402:19)',
    '    at fetchWrapper (sdk.js:80:7)',
    '    at invoke (sdk.js:51:20)',
    '    at markSdkWrapper (sdk.js:401:9)',
  ].join('\n');

  it('V8: the lines above the caller, whatever path led to it, cut at any depth', () => {
    expect(probeKey(v8Outer(['    at a (app.js:1:1)']), v8Inner(['    at a (app.js:1:1)']))).toBe(
      above,
    );
    // cut by Error.stackTraceLimit: the outer goes further down the path than the inner
    expect(
      probeKey(
        v8Outer(['    at b (app.js:2:2)', '    at c (app.js:3:3)', '    at d (app.js:4:4)']),
        v8Inner(['    at b (app.js:2:2)']),
      ),
    ).toBe(above);
  });

  it("Firefox/WebKit (no header, a trailing newline): the trailing blank is not the caller's line", () => {
    const outer = 'markSdkWrapper@sdk.js:396:19\ninstall@sdk.js:50:3\na@app.js:1:1\n';
    const inner =
      'thrower@sdk.js:402:19\nfetchWrapper@sdk.js:80:7\nmarkSdkWrapper@sdk.js:401:9\ninstall@sdk.js:50:3\nb@app.js:2:2\n';
    expect(probeKey(outer, inner)).toBe(
      'thrower@sdk.js:402:19\nfetchWrapper@sdk.js:80:7\nmarkSdkWrapper@sdk.js:401:9',
    );
  });

  it('Firefox/WebKit, the caller cut off: the whole inner, not the inner up to its trailing blank', () => {
    const inner = 'thrower@sdk.js:402:19\nfetchWrapper@sdk.js:80:7\n';
    expect(probeKey('markSdkWrapper@sdk.js:396:19\ninstall@sdk.js:50:3\n', inner)).toBe(inner);
  });

  it("the inner's own first line is never the cut (a header both stacks share)", () => {
    expect(probeKey('Error\n    at x (a.js:1:1)', 'Error\n    at y (a.js:2:2)')).toBe(
      'Error\n    at y (a.js:2:2)',
    );
  });

  it('no line of the outer found in the inner (the caller cut off too): the whole inner', () => {
    const inner = 'Error\n    at thrower (sdk.js:402:19)\n    at w1 (sdk.js:1:1)';
    expect(probeKey(v8Outer([]), inner)).toBe(inner);
  });
});

describe('buildCrashJson', () => {
  it('builds the Android-parity container from an Error (name/reason/structured frames)', () => {
    const err = errorWith(
      'TypeError',
      'Cannot read x',
      'TypeError: Cannot read x\n    at handleClick (app.min.js:1:2345)\n    at onClick (app.min.js:1:1200)',
    );
    const crash = buildCrashJson(err, { parseStack: parseV8Stack, handled: true });
    expect(crash).toBeDefined();
    expect(crash?.exception_type).toBe('error');
    expect(crash?.ndkCrash).toBe(false);
    expect(crash?.handled).toBe(true);
    expect(crash?.exception.name).toBe('TypeError');
    expect(crash?.exception.reason).toBe('Cannot read x');
    expect(crash?.exception.frames).toHaveLength(2);
    const f0 = crash?.exception.frames[0];
    expect(f0?.trace).toBe('at handleClick (app.min.js:1:2345)'); // no debugId suffix — it's a separate field
    expect(f0?.user).toBe(true);
    expect(f0?.data).toEqual({
      source: 'app.min.js',
      member: 'handleClick',
      line: 1,
      column: 2345,
    });
    expect(f0?.debug_id).toBeUndefined(); // no build injected one
  });

  it('stamps per-frame debug_id from the registration global', () => {
    const registrationStack = 'Error\n    at app.min.js:1:1'; // top frame file = app.min.js
    const globalObject = { _bugseeDebugIds: { [registrationStack]: 'dbg-uuid' } };
    const err = errorWith('Error', 'boom', 'Error: boom\n    at handleClick (app.min.js:1:2345)');
    const crash = buildCrashJson(err, { parseStack: parseV8Stack, globalObject });
    expect(crash?.exception.frames[0]?.debug_id).toBe('dbg-uuid');
  });

  // The worker symbolicates by per-frame debug_id BEFORE it signs, so frames an enricher supplies (the call site of a stackless async
  // rejection) must carry the debug_id too: without it the grouping location is the MINIFIED position, which changes every deploy.
  it('stamps debug_id onto frames an enricher supplies, on the Error path', () => {
    const registrationStack = 'Error\n    at app.min.js:1:1';
    const globalObject = { _bugseeDebugIds: { [registrationStack]: 'dbg-uuid' } };
    const err = errorWith('NotSupportedError', 'no sources', undefined as never);
    Object.defineProperty(err, 'stack', { value: undefined });
    const callSite: StackFrame[] = [
      { function: 'startPlayback', file: 'app.min.js', line: 1, column: 2345, origin: 'call' },
      { function: 'other', file: 'unregistered.js', line: 3, column: 4, origin: 'call' },
    ];
    const crash = buildCrashJson(err, {
      parseStack: parseV8Stack,
      globalObject,
      enrichFrames: () => callSite,
    });
    expect(crash?.exception.frames.map((f) => f.debug_id)).toEqual(['dbg-uuid', undefined]);
    expect(crash?.exception.frames[0]?.origin).toBe('call');
  });

  it('stamps debug_id onto frames an enricher supplies, on the non-Error path', () => {
    const registrationStack = 'Error\n    at app.min.js:1:1';
    const globalObject = { _bugseeDebugIds: { [registrationStack]: 'dbg-uuid' } };
    const crash = buildCrashJson(
      { code: 7 },
      {
        parseStack: parseV8Stack,
        globalObject,
        syntheticFrames: [{ function: 'caller', file: 'unregistered.js', line: 1, column: 1 }],
        enrichFrames: () => [
          { function: 'startPlayback', file: 'app.min.js', line: 1, column: 2345 },
        ],
      },
    );
    expect(crash?.exception.frames[0]?.debug_id).toBe('dbg-uuid');
  });

  describe('the caller-site frames given LAZILY (round 16 U1)', () => {
    const registrationStack = 'Error\n    at app.min.js:1:1';
    const globalObject = { _bugseeDebugIds: { [registrationStack]: 'dbg-uuid' } };
    const caller = (): StackFrame[] => [
      { function: 'checkout', file: 'app.min.js', line: 3, column: 4 },
    ];

    it('a non-Error takes them at once', () => {
      const crash = buildCrashJson('declined', {
        parseStack: parseV8Stack,
        globalObject,
        syntheticFrames: caller,
      });
      expect(crash.exception.frames.map((f) => f.data?.member)).toEqual(['checkout']);
    });

    it('a stripped Error takes them, debug-id stamped; one with frames of its own never asks', () => {
      const stripped = new Error('declined');
      stripped.stack = '';
      const crash = buildCrashJson(stripped, {
        parseStack: parseV8Stack,
        globalObject,
        syntheticFrames: caller,
      });
      expect(crash.exception.frames.map((f) => f.data?.member)).toEqual(['checkout']);
      expect(crash.exception.frames[0]?.debug_id).toBe('dbg-uuid');
      // A LIST (not a function) locates a stripped Error too.
      const listed = new Error('declined');
      listed.stack = '';
      expect(
        buildCrashJson(listed, {
          parseStack: parseV8Stack,
          syntheticFrames: caller(),
        }).exception.frames.map((f) => f.data?.member),
      ).toEqual(['checkout']);
      const asked = vi.fn(caller);
      buildCrashJson(new Error('own'), { parseStack: parseV8Stack, syntheticFrames: asked });
      expect(asked).not.toHaveBeenCalled();
    });
  });

  describe("the SDK's own caller frames are never the location (round 17)", () => {
    const sdk = (fn: string): StackFrame => ({
      function: fn,
      file: '/srv/app/node_modules/@bugsee/node/dist/index.js',
      line: 9,
      column: 9,
    });
    const app: StackFrame = {
      function: 'checkoutRoute',
      file: '/srv/app/src/routes.js',
      line: 3,
      column: 4,
    };
    const stripped = (): Error => {
      const error = new Error('card declined');
      error.stack = '';
      return error;
    };
    const traces = (crash: CrashJson): string[] => crash.exception.frames.map((f) => f.trace);

    it.each([
      ['a stripped Error', stripped],
      ['a thrown string', () => 'card declined'],
    ])('%s: from the first application frame', (_n, value) => {
      const crash = buildCrashJson(value(), {
        syntheticFrames: [sdk('reportServerThrown'), sdk('emit'), app],
      });
      expect(crash.exception.frames[0]?.data?.member).toBe('checkoutRoute');
      expect(crash.exception.frames).toHaveLength(1);
    });

    it.each([
      ['a stripped Error', stripped],
      ['a thrown string', () => 'card declined'],
    ])('%s: only SDK frames: the marker leads, they follow as context', (_n, value) => {
      const crash = buildCrashJson(value(), {
        syntheticFrames: [sdk('reportServerThrown'), sdk('emit')],
      });
      expect(traces(crash)[0]).toBe('at card declined (<unknown>)');
      expect(crash.exception.frames.slice(1).map((f) => f.data?.member)).toEqual([
        'reportServerThrown',
        'emit',
      ]);
    });

    it("a stripped Error's caller frames go through the enricher, as a non-Error's do", () => {
      const seen: StackFrame[][] = [];
      const crash = buildCrashJson(stripped(), {
        syntheticFrames: [app],
        enrichFrames: (_error, frames) => {
          seen.push(frames);
          return frames.map((frame) => ({ ...frame, variables: { order: '42' } }));
        },
      });
      expect(seen.map((frames) => frames.length)).toEqual([0, 1]); // its own (none), then the caller's
      expect(crash.exception.frames[0]?.variables).toEqual({ order: '42' });
    });

    it("an enricher that SUPPLIES frames for a stripped Error's caller frames has them debug-id stamped", () => {
      const registrationStack = 'Error\n    at app.min.js:1:1';
      const crash = buildCrashJson(stripped(), {
        parseStack: parseV8Stack,
        globalObject: { _bugseeDebugIds: { [registrationStack]: 'dbg-uuid' } },
        syntheticFrames: [app],
        enrichFrames: (_error, frames) =>
          frames.length === 0
            ? frames
            : [{ function: 'f', file: 'app.min.js', line: 1, column: 2 }],
      });
      expect(crash.exception.frames[0]?.debug_id).toBe('dbg-uuid');
    });
  });

  describe('debug-ids on the caller-site frames of a thrown NON-Error', () => {
    // `throw false`, `Promise.reject({...})`, an Angular `HttpErrorResponse`: the value has no stack, so the frames are the
    // caller's (`callSiteFrames`). They are the ONLY frames the report has, and the worker symbolicates per frame by
    // `debug_id`; a frame without one ships minified and the report still comes back `ready` (never `missing_sym`).
    const registrationStack = 'Error\n    at https://app.example/chunk-A.js:9:9';
    const globalObject = { _bugseeDebugIds: { [registrationStack]: 'dbg-A' } };
    const callSite = (): StackFrame[] => [
      { function: 'handleError', file: 'https://app.example/chunk-A.js', line: 3, column: 4 },
      { function: 'other', file: 'https://app.example/unregistered.js', line: 5, column: 6 },
    ];

    it('stamps them when NO enricher is configured', () => {
      const crash = buildCrashJson(false, {
        parseStack: parseV8Stack,
        globalObject,
        syntheticFrames: callSite(),
      });
      expect(crash.exception.frames.map((f) => f.debug_id)).toEqual(['dbg-A', undefined]);
    });

    it('stamps them when the enricher hands back the SAME array (the stamp must not hinge on identity)', () => {
      const crash = buildCrashJson(
        { status: 500 },
        {
          parseStack: parseV8Stack,
          globalObject,
          syntheticFrames: callSite(),
          enrichFrames: (_value, frames) => frames,
        },
      );
      expect(crash.exception.frames.map((f) => f.debug_id)).toEqual(['dbg-A', undefined]);
    });

    it('stamps them when the enricher decorates them in place and returns the same array', () => {
      const crash = buildCrashJson('payment failed', {
        parseStack: parseV8Stack,
        globalObject,
        syntheticFrames: callSite(),
        enrichFrames: (_value, frames) => {
          for (const frame of frames) frame.variables = { seen: 'yes' };
          return frames;
        },
      });
      expect(crash.exception.frames.map((f) => f.debug_id)).toEqual(['dbg-A', undefined]);
      expect(crash.exception.frames[0]?.variables).toEqual({ seen: 'yes' });
    });

    it('stamps the enricher’s replacement frames and the caller-site frames it dropped are not resurrected', () => {
      const crash = buildCrashJson(0, {
        parseStack: parseV8Stack,
        globalObject,
        syntheticFrames: callSite(),
        enrichFrames: () => [
          { function: 'origin', file: 'https://app.example/chunk-A.js', line: 7, column: 8 },
        ],
      });
      expect(crash.exception.frames.map((f) => [f.data?.line, f.debug_id])).toEqual([[7, 'dbg-A']]);
    });

    it('still ships the report, unstamped, when the stack parser throws while stamping', () => {
      // `parseStack` is injected, and stamping parses every registered stack with it. Before stamping existed on this path a
      // throwing parser was contained by `callSiteFrames`; it must not cost the report now.
      const crash = buildCrashJson(false, {
        parseStack: () => {
          throw new Error('parser blew up');
        },
        globalObject,
        syntheticFrames: callSite(),
        enrichFrames: (_value, frames) => [...frames],
      });
      expect(crash.exception.name).toBe('Boolean');
      expect(crash.exception.reason).toBe('false');
      expect(crash.exception.frames.map((f) => f.data?.line)).toEqual([3, 5]);
      expect(crash.exception.frames.every((f) => f.debug_id === undefined)).toBe(true);
    });

    it('ships no debug_id when the build injected none', () => {
      const crash = buildCrashJson(false, {
        parseStack: parseV8Stack,
        globalObject: {},
        syntheticFrames: callSite(),
      });
      expect(crash.exception.frames.every((f) => f.debug_id === undefined)).toBe(true);
    });
  });

  it('tells an enricher how deep in the cause chain it is (0 = the reported error), so it can act on the reported error only', () => {
    const calls: Array<{ message: string; depth: number | undefined }> = [];
    const inner = errorWith('Error', 'inner', 'Error: inner\n    at i (a.js:1:1)');
    const outer = errorWith('Error', 'outer', 'Error: outer\n    at o (a.js:2:2)');
    (outer as { cause?: unknown }).cause = inner;
    buildCrashJson(outer, {
      parseStack: parseV8Stack,
      enrichFrames: (error, frames, info) => {
        calls.push({ message: (error as Error).message, depth: info?.depth });
        return frames;
      },
    });
    expect(calls).toEqual([
      { message: 'outer', depth: 0 },
      { message: 'inner', depth: 1 },
    ]);
    const synthetic: Array<number | undefined> = [];
    buildCrashJson('a string', {
      syntheticFrames: [{ function: 'f', file: 'a.js', line: 1, column: 1 }],
      enrichFrames: (_error, frames, info) => {
        synthetic.push(info?.depth);
        return frames;
      },
    });
    expect(synthetic).toEqual([0]);
  });

  it('recurses the cause chain', () => {
    const inner = errorWith('RangeError', 'inner', 'RangeError: inner\n    at f (a.js:2:2)');
    const outer = errorWith('Error', 'outer', 'Error: outer\n    at g (b.js:3:3)');
    (outer as { cause?: unknown }).cause = inner;
    const crash = buildCrashJson(outer, { parseStack: parseV8Stack });
    expect(crash?.exception.cause?.name).toBe('RangeError');
    expect(crash?.exception.cause?.frames[0]?.trace).toBe('at f (a.js:2:2)');
  });

  it('stamps the debug_id on EVERY link of the cause chain, not just the reported error', () => {
    // The cause is often the frame that matters (and a React component stack rides in as one): the worker
    // symbolicates each link by its own per-frame `debug_id`.
    const registrationStack = 'Error\n    at reg (https://app.example/chunk-A.js:9:9)';
    const globalObject = { _bugseeDebugIds: { [registrationStack]: 'dbg-A' } };
    const root = errorWith(
      'Error',
      'root',
      'Error: root\n    at r (https://app.example/chunk-A.js:1:1)',
    );
    const mid = errorWith(
      'Error',
      'mid',
      'Error: mid\n    at m (https://app.example/other.js:2:2)',
    );
    const outer = errorWith(
      'Error',
      'outer',
      'Error: outer\n    at o (https://app.example/chunk-A.js:3:3)',
    );
    (mid as { cause?: unknown }).cause = root;
    (outer as { cause?: unknown }).cause = mid;
    const crash = buildCrashJson(outer, { parseStack: parseV8Stack, globalObject });
    expect(crash.exception.frames[0]?.debug_id).toBe('dbg-A');
    expect(crash.exception.cause?.frames[0]?.debug_id).toBeUndefined(); // other.js registered nothing
    expect(crash.exception.cause?.cause?.frames[0]?.debug_id).toBe('dbg-A');
  });

  it('guards a cause CYCLE (self-cause does not recurse / loop)', () => {
    const err = errorWith('Error', 'x', 'Error: x\n    at f (a.js:1:1)');
    (err as { cause?: unknown }).cause = err;
    const crash = buildCrashJson(err, { parseStack: parseV8Stack });
    expect(crash?.exception.cause).toBeUndefined();
  });

  it('caps the cause chain at 10 levels', () => {
    // Build 12 chained errors; the 11th cause (depth 10) must not be attached.
    let tip = errorWith('Error', 'e12', 'Error: e12\n    at f (a.js:12:1)');
    for (let i = 11; i >= 1; i -= 1) {
      const outer = errorWith('Error', `e${i}`, `Error: e${i}\n    at f (a.js:${i}:1)`);
      (outer as { cause?: unknown }).cause = tip;
      tip = outer;
    }
    let node = buildCrashJson(tip, { parseStack: parseV8Stack })?.exception;
    let depth = 0;
    while (node?.cause) {
      node = node.cause;
      depth += 1;
    }
    expect(depth).toBe(10); // 10 causes attached, the 11th dropped
  });

  it('defaults handled to false', () => {
    const err = errorWith('Error', 'x', 'Error: x\n    at f (a.js:1:1)');
    expect(buildCrashJson(err, { parseStack: parseV8Stack })?.handled).toBe(false);
  });

  describe('frame attribution', () => {
    const framesOf = (stack: string): Array<{ trace: string; user: boolean }> =>
      (buildCrashJson(errorWith('Error', 'x', stack), { parseStack: parseV8Stack }) as CrashJson)
        .exception.frames;

    it("marks the SDK's own frames as not the user's", () => {
      // The SDK sits between the throw and the capture, so its frames are ALWAYS on the stack. Calling
      // them the user's puts SDK internals at the top of every trace and feeds them into grouping.
      const frames = framesOf(
        [
          'Error: x',
          '    at handler (/app/src/routes.ts:10:5)',
          '    at run (/app/node_modules/@bugsee/node/dist/index.js:776:12)',
          '    at Object.run (/app/node_modules/.pnpm/@bugsee+core@0.1.0/node_modules/@bugsee/core/dist/index.cjs:5:1)',
        ].join('\n'),
      );
      expect(frames.map((f) => f.user)).toEqual([true, false, false]);
    });

    it("marks node internals as not the user's", () => {
      const frames = framesOf(
        [
          'Error: x',
          '    at handler (/app/src/routes.ts:10:5)',
          '    at Server.emit (node:events:509:28)',
          '    at process.processTicksAndRejections (node:internal/process/task_queues:104:5)',
        ].join('\n'),
      );
      expect(frames.map((f) => f.user)).toEqual([true, false, false]);
    });

    it("does not mistake an application path that merely mentions bugsee for the SDK's", () => {
      const frames = framesOf(
        [
          'Error: x',
          '    at f (/app/src/bugsee-client.ts:3:1)',
          '    at g (/app/src/@bugsee.ts:1:1)',
        ].join('\n'),
      );
      expect(frames.map((f) => f.user)).toEqual([true, true]);
    });

    it("treats a frame with no file as the user's; V8's position-less `at <anonymous>` is a builtin, not the user's", () => {
      const fileless = buildCrashJson(errorWith('Error', 'x', 'Error: x'), {
        parseStack: () => [{ function: 'f' }],
      }) as CrashJson;
      expect(fileless.exception.frames.map((f) => f.user)).toEqual([true]);
      expect(framesOf('Error: x\n    at <anonymous>').map((f) => f.user)).toEqual([false]);
      expect(framesOf('Error: x\n    at Array.map (<anonymous>)').map((f) => f.user)).toEqual([
        false,
      ]);
    });

    it("an SDK chunk named by a bundler from its URL-ENCODED path is the SDK's (Turbopack: node_modules_%40bugsee_...)", () => {
      const frames = framesOf(
        [
          'Error: x',
          '    at app (http://localhost:3000/_next/static/chunks/src_app_page_tsx._.js:1:1)',
          '    at instrumented (http://localhost:3000/_next/static/chunks/node_modules_%40bugsee_bugsee_index_mjs_1b7cl24ipzxeo._.js:24080:72)',
          '    at x (http://localhost:3000/_next/static/chunks/node_modules_@bugsee_core_dist_index_mjs_aa._.js:1:1)',
          '    at y (http://localhost:3000/node_modules/%40bugsee/core/dist/index.mjs:1:1)',
          '    at z (http://localhost:3000/assets/my_%40bugsee_notes.js:1:1)',
        ].join('\n'),
      );
      expect(frames.map((f) => f.user)).toEqual([true, false, false, false, true]);
    });

    it("an engine's own native frame is not the user's: V8 `new Promise (<anonymous>)`, JavaScriptCore `[native code]`", () => {
      const native = buildCrashJson(errorWith('Error', 'x', 'Error: x'), {
        parseStack: () => [
          { function: 'Promise', file: '[native code]' },
          { function: 'new Promise', file: '<anonymous>' },
          { function: 'eval', file: '<anonymous>', line: 1, column: 1 }, // `new Function` code: the application's
          { function: 'app', file: 'https://a.test/app.js', line: 2, column: 3 },
        ],
      }) as CrashJson;
      expect(native.exception.frames.map((f) => f.user)).toEqual([false, false, true, true]);
    });

    it("Bun's own frames are not the user's: its builtins (`native:1:11`), host functions (`unknown`) and the parser (`<parse> (:0)`)", () => {
      // Measured on Bun 1.4.5 (JSON.parse('{'), [].forEach, new Promise, [].sort, new URL('x') throwing in the application).
      const stack = [
        'SyntaxError: JSON Parse error',
        '    at <parse> (:0)',
        '    at parse (unknown)',
        '    at new Promise (native:1:11)',
        '    at forEach (native:1:11)',
        '    at sort (unknown)',
        '    at app (/srv/app/index.js:4:5)',
        // An application's own files that merely look like those: theirs.
        '    at a (/srv/app/native:1:11)',
        '    at b (native/x.js:1:11)',
        '    at c (/srv/app/unknown)',
        '    at d (unknown.js:3:4)',
        '    at e (unknown:3:4)',
        '    at f (app.js:0)',
      ].join('\n');
      const crash = buildCrashJson(errorWith('SyntaxError', 'JSON Parse error', stack), {
        parseStack: parseV8Stack,
      }) as CrashJson;
      expect(crash.exception.frames.map((f) => [f.data?.member, f.user])).toEqual([
        ['<parse>', false],
        ['parse', false],
        ['new Promise', false],
        ['forEach', false],
        ['sort', false],
        ['app', true],
        ['a', true],
        ['b', true],
        ['c', true],
        ['d', true],
        ['e', true],
        ['f', true],
      ]);
    });

    it("a location registered as the SDK's own (markSdkFrames: the rejection hook's probe) is not the user's, wherever it is bundled", () => {
      const file = 'https://shop.test/assets/index-3f2a.js'; // the SDK and the application in ONE bundle
      const at = (line: number, column: number) => ({ function: 'f', file, line, column });
      markSdkFrames([
        at(20667, 69),
        at(20675, 29),
        { function: 'new Promise', file: '<anonymous>' },
      ]);
      const crash = buildCrashJson(errorWith('Error', 'x', 'Error: x'), {
        parseStack: () => [
          at(30201, 13),
          at(20667, 69),
          at(20675, 29),
          at(20667, 70),
          at(20668, 69),
        ],
      }) as CrashJson;
      expect(crash.exception.frames.map((f) => f.user)).toEqual([true, false, false, true, true]);
    });

    it('a frame registered WITHOUT a line and column is ignored: it would take every position-less frame of that file', () => {
      markSdkFrames([{ function: 'g', file: 'https://cdn.test/lib.js' }]);
      const crash = buildCrashJson(errorWith('Error', 'x', 'Error: x'), {
        parseStack: () => [{ function: 'h', file: 'https://cdn.test/lib.js' }],
      }) as CrashJson;
      expect(crash.exception.frames.map((f) => f.user)).toEqual([true]);
    });

    describe('markSdkWrapper: the frames an SDK wrapper puts between the application and the function it wraps', () => {
      // A wrapper as the SDK's interceptors build one: it calls what it wraps from ONE source location, which is the top non-native
      // frame of anything that function throws (a native fetch rejecting, a WebSocket constructor refusing a URL).
      const wrap =
        (original: (...args: never[]) => unknown) =>
        (...args: never[]): unknown =>
          original(...args);
      const thrownThrough = (wrapper: (...args: never[]) => unknown): unknown => {
        try {
          // A NATIVE function that throws (no frame of its own a reader could use), called through the wrapper.
          (wrapper as (text: string) => unknown)('{');
        } catch (error) {
          return error;
        }
        return undefined;
      };
      const users = (error: unknown) =>
        (buildCrashJson(error, { parseStack: parseV8Stack }) as CrashJson).exception.frames.map(
          (f) => [f.data?.member, f.user],
        );

      it("before registration the wrapper is the user's top frame; after it, the application's caller is", () => {
        const before = thrownThrough(wrap(JSON.parse as never));
        expect(users(before).find(([, user]) => user)?.[0]).not.toBe('thrownThrough');
        markSdkWrapper((thrower) => wrap(thrower)());
        const after = thrownThrough(wrap(JSON.parse as never));
        expect(users(after).find(([, user]) => user)?.[0]).toBe('thrownThrough');
      });

      it('an invoke that returns a rejected promise (an async wrapper) leaves no unhandled rejection, whatever the global Promise is', async () => {
        const NativePromise = Promise;
        const node = (globalThis as unknown as { process: NodeLikeProcess }).process;
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown): void => {
          unhandled.push(reason);
        };
        node.on('unhandledRejection', onUnhandled);
        vi.stubGlobal('Promise', class ZoneAwarePromise {});
        try {
          markSdkWrapper((thrower) =>
            NativePromise.resolve().then(() => {
              thrower();
            }),
          );
        } finally {
          vi.unstubAllGlobals();
        }
        await macrotask(NativePromise);
        node.off('unhandledRejection', onUnhandled);
        expect(unhandled).toEqual([]);
      });

      it('never throws: an invoke that throws its own error, or never calls the thrower, registers nothing', () => {
        expect(() =>
          markSdkWrapper(() => {
            throw new Error('the wrapper refused');
          }),
        ).not.toThrow();
        expect(() => markSdkWrapper(() => undefined)).not.toThrow();
      });

      describe('deferred probes (#922: a script that never builds a crash takes none until somebody resolves them)', () => {
        afterEach(() => deferSdkProbes(false));
        const fresh = async () => {
          vi.resetModules();
          forgetSharedRegistries();
          return import('./crash');
        };
        const users = (crash: typeof import('./crash'), error: unknown) =>
          (
            crash.buildCrashJson(error, { parseStack: parseV8Stack }) as CrashJson
          ).exception.frames.map((f) => [f.data?.member, f.user]);

        it('runs nothing when marked; the first report runs it once, inside `quiet`, and registers the same frames', async () => {
          const eager = await fresh();
          const wrapped = wrap(JSON.parse as never);
          eager.markSdkWrapper((thrower) => wrap(thrower)());
          const expected = users(eager, thrownThrough(wrapped));

          const crash = await fresh();
          const log: string[] = [];
          crash.deferSdkProbes();
          crash.markSdkWrapper(
            (thrower) => {
              log.push('invoke');
              return wrap(thrower)();
            },
            (run) => {
              log.push('quiet');
              run();
              log.push('loud');
            },
          );
          expect(log).toEqual([]);
          const error = thrownThrough(wrapped);
          expect(users(crash, error)).toEqual(expected);
          expect(expected.find(([, user]) => user)?.[0]).toBe('thrownThrough');
          users(crash, error);
          expect(log).toEqual(['quiet', 'invoke', 'loud']);
        });

        it('keeps a bounded number, leaving room for the probes another copy takes at once', async () => {
          const crash = await fresh();
          let invoked = 0;
          crash.deferSdkProbes();
          for (let i = 0; i < 100; i++) crash.markSdkWrapper(() => void invoked++);
          crash.deferSdkProbes(false);
          const wrapped = wrap(JSON.parse as never);
          crash.markSdkWrapper((thrower) => wrap(thrower)());
          expect(users(crash, thrownThrough(wrapped)).find(([, user]) => user)?.[0]).toBe(
            'thrownThrough',
          );
          expect(invoked).toBe(32);
        });

        it('never throws when the runtime refuses the probe itself (a page replaced `Error`)', async () => {
          const crash = await fresh();
          vi.stubGlobal('Error', function hostile() {
            throw new TypeError('refused');
          });
          try {
            expect(() => crash.markSdkWrapper((thrower) => thrower())).not.toThrow();
          } finally {
            vi.unstubAllGlobals();
          }
        });

        it('never throws: a `quiet` or an invoke that throws registers nothing', async () => {
          const crash = await fresh();
          crash.deferSdkProbes();
          crash.markSdkWrapper(
            (thrower) => thrower(),
            () => {
              throw new Error('refused');
            },
          );
          crash.markSdkWrapper(() => undefined);
          const error = thrownThrough(wrap(JSON.parse as never));
          expect(() => users(crash, error)).not.toThrow();
        });
      });

      describe('resolution (a fresh module per test: the registry is process-wide)', () => {
        const fresh = async () => {
          vi.resetModules();
          forgetSharedRegistries(); // the registries are process-wide (every copy of core shares them): start empty
          return import('./crash');
        };
        const at = (fn: string, file: string, line: number) => ({
          function: fn,
          file,
          line,
          column: 1,
        });
        // The parser a report brings: the probe's outer stack, its inner stack, then the reported error's own stack.
        const scripted = (outer: StackFrame[], inner: StackFrame[]) => {
          const answers = [outer, inner];
          return (): StackFrame[] => answers.shift() ?? [];
        };
        // A probe taken in an engine whose stacks the V8 parser cannot read (`isUserFrame` resolves with it): no frames at all.
        const unreadableByV8 = (crash: typeof import('./crash')) => {
          const v8 = Error as unknown as { stackTraceLimit: number }; // V8's knob, absent from the portable lib types
          const limit = v8.stackTraceLimit;
          v8.stackTraceLimit = 0;
          try {
            crash.markSdkWrapper((thrower) => thrower());
          } finally {
            v8.stackTraceLimit = limit;
          }
        };

        it("registers exactly the frames between the thrower and the probe's caller; the boundary is the CALLER, at its exact location", async () => {
          const crash = await fresh();
          crash.markSdkWrapper((thrower) => thrower());
          crash.buildCrashJson(errorWith('Error', 'x', 'Error: x'), {
            parseStack: scripted(
              [at('e', 'sdk.js', 9), at('i', 'sdk.js', 5)], // the probe function (minified to `e`), then its caller
              [
                at('r', 'sdk.js', 1), // the thrower
                at('e', 'other.js', 2), // the probe's name in ANOTHER file
                at('e', 'sdk.js', 3), // a WRAPPER a minifier also named `e`, in the probe's own file: not the boundary
                at('i', 'sdk.js', 6), // the caller's name and file at another line: not the caller
                { ...at('i', 'sdk.js', 5), column: 9 }, // ... or at another column of its line
                at('e', 'sdk.js', 4), // the probe itself
                at('i', 'sdk.js', 5), // the caller, exactly where the outer stack has it: the boundary
              ],
            ),
          });
          const user = (frame: StackFrame) => crash.isUserFrame(frame);
          expect(
            [
              at('r', 'sdk.js', 1),
              at('e', 'other.js', 2),
              at('e', 'sdk.js', 3),
              at('i', 'sdk.js', 6),
              { ...at('i', 'sdk.js', 5), column: 9 },
              at('e', 'sdk.js', 4),
              at('i', 'sdk.js', 5),
            ].map(user),
          ).toEqual([true, false, false, false, false, true, true]);
        });

        it('the frame above the caller must be the probe function itself, else the probe is not placed', async () => {
          const crash = await fresh();
          unreadableByV8(crash); // isUserFrame would otherwise resolve it with the V8 parser, on its real stacks
          const error = errorWith('Error', 'x', 'Error: x');
          crash.buildCrashJson(error, {
            parseStack: scripted(
              [at('e', 'sdk.js', 9), at('i', 'sdk.js', 5)],
              [
                at('r', 'sdk.js', 1),
                at('m', 'a.js', 7),
                at('q', 'sdk.js', 4),
                at('i', 'sdk.js', 5),
              ],
            ),
          });
          expect(crash.isUserFrame(at('m', 'a.js', 7))).toBe(true); // `q` is not the probe: nothing registered, still pending
          crash.buildCrashJson(error, {
            parseStack: scripted(
              [at('e', 'sdk.js', 9), at('i', 'sdk.js', 5)],
              [
                at('r', 'sdk.js', 1),
                at('m', 'a.js', 7),
                at('e', 'other.js', 4),
                at('i', 'sdk.js', 5),
              ],
            ),
          });
          expect(crash.isUserFrame(at('m', 'a.js', 7))).toBe(true); // the probe's name in another file is not the probe either
          crash.buildCrashJson(error, {
            parseStack: scripted(
              [at('e', 'sdk.js', 9)], // a probe called from nowhere a parser shows: no caller to find
              [at('r', 'sdk.js', 1), at('m', 'a.js', 7), at('e', 'sdk.js', 4)],
            ),
          });
          expect(crash.isUserFrame(at('m', 'a.js', 7))).toBe(true);
        });

        it('a probe this parser cannot place stays pending for the next report; one with nothing between is done', async () => {
          const crash = await fresh();
          unreadableByV8(crash);
          const error = errorWith('Error', 'x', 'Error: x');
          crash.buildCrashJson(error, { parseStack: scripted([], []) }); // no anchor: pending
          crash.buildCrashJson(error, {
            parseStack: scripted(
              [at('p', 'sdk.js', 9), at('q', 'sdk.js', 8)],
              [at('x', 'sdk.js', 1)],
            ),
          }); // no boundary: pending
          crash.buildCrashJson(error, {
            parseStack: scripted(
              [at('p', 'sdk.js', 9), at('q', 'sdk.js', 8)],
              [
                at('x', 'sdk.js', 1),
                at('m', 'a.js', 7),
                at('p', 'sdk.js', 2),
                at('q', 'sdk.js', 8),
              ],
            ),
          });
          expect(crash.isUserFrame(at('m', 'a.js', 7))).toBe(false); // the third report resolved it
          crash.markSdkWrapper((thrower) => thrower());
          const parse = vi.fn(
            scripted(
              [at('p', 'sdk.js', 9), at('q', 'sdk.js', 8)],
              [at('x', 'sdk.js', 1), at('p', 'sdk.js', 2), at('q', 'sdk.js', 8)],
            ),
          );
          crash.buildCrashJson(error, { parseStack: parse }); // adjacent: nothing to register, and done
          parse.mockClear();
          crash.buildCrashJson(error, { parseStack: parse });
          expect(parse).toHaveBeenCalledTimes(1); // only the report's own stack: no probe left to parse
        });

        it('isUserFrame resolves them itself (V8): a caller that judges frames without building a report, as node local variables do', async () => {
          const crash = await fresh();
          crash.markSdkWrapper((thrower) => wrap(thrower)());
          const frames = parseV8Stack(
            String((thrownThrough(wrap(JSON.parse as never)) as Error).stack),
          );
          const caller = frames.findIndex((f) => f.function === 'thrownThrough');
          expect(caller).toBeGreaterThan(1);
          // No report has been built: the wrapper's frame is the SDK's all the same, and the application's caller stays the user's.
          expect(crash.isUserFrame(frames[caller - 1] as StackFrame)).toBe(false);
          expect(crash.isUserFrame(frames[caller] as StackFrame)).toBe(true);
        });

        it('a parser that could not place a probe is not asked again; another parser still may', async () => {
          const crash = await fresh();
          unreadableByV8(crash);
          const error = errorWith('Error', 'x', 'Error: x');
          const blind = vi.fn((): StackFrame[] => []);
          crash.buildCrashJson(error, { parseStack: blind });
          expect(blind).toHaveBeenCalledTimes(2); // the probe's outer stack, then the report's own
          blind.mockClear();
          crash.buildCrashJson(error, { parseStack: blind });
          expect(blind).toHaveBeenCalledTimes(1); // the report's own only
          const throwing = vi.fn((stack: string): StackFrame[] => {
            if (stack !== 'Error: x') throw new Error('parser'); // the probe's stack, not the report's
            return [];
          });
          crash.buildCrashJson(error, { parseStack: throwing });
          throwing.mockClear();
          crash.buildCrashJson(error, { parseStack: throwing });
          expect(throwing).toHaveBeenCalledTimes(1); // a throwing parser is not asked again either
          crash.buildCrashJson(error, {
            parseStack: scripted(
              [at('p', 'sdk.js', 9), at('q', 'sdk.js', 8)],
              [
                at('x', 'sdk.js', 1),
                at('m', 'a.js', 7),
                at('p', 'sdk.js', 2),
                at('q', 'sdk.js', 8),
              ],
            ),
          });
          expect(crash.isUserFrame(at('m', 'a.js', 7))).toBe(false);
        });

        it('keeps at most 64 probes pending', async () => {
          const crash = await fresh();
          for (const wrapper of distinctWrappers(65))
            crash.markSdkWrapper((thrower) => wrapper(thrower));
          const parse = vi.fn((): StackFrame[] => []);
          crash.buildCrashJson(errorWith('Error', 'x', 'Error: x'), { parseStack: parse });
          expect(parse).toHaveBeenCalledTimes(64 + 1); // the outer of each (no anchor, so not the inner), then the report's stack
        });

        it('the same probe taken again (a relaunch) is not pending twice, nor again once resolved: repeats cannot fill the bound', async () => {
          const crash = await fresh();
          const probe = (): void => crash.markSdkWrapper((thrower) => thrower());
          const relaunch = (): void => probe(); // the same probe, reached from another caller
          for (let i = 0; i < 100; i++) (i % 2 === 0 ? probe : relaunch)();
          const blind = vi.fn((): StackFrame[] => []);
          crash.buildCrashJson(errorWith('Error', 'x', 'Error: x'), { parseStack: blind });
          expect(blind).toHaveBeenCalledTimes(1 + 1); // ONE probe pending (its outer), then the report's stack
          crash.buildCrashJson(errorWith('Error', 'x', 'Error: x'), { parseStack: parseV8Stack }); // resolves it
          probe();
          relaunch();
          const after = vi.fn((): StackFrame[] => []);
          crash.buildCrashJson(errorWith('Error', 'x', 'Error: x'), { parseStack: after });
          expect(after).toHaveBeenCalledTimes(1); // nothing pending: the repeat was already resolved
          for (const wrapper of distinctWrappers(64))
            crash.markSdkWrapper((thrower) => wrapper(thrower));
          const full = vi.fn((): StackFrame[] => []);
          crash.buildCrashJson(errorWith('Error', 'x', 'Error: x'), { parseStack: full });
          expect(full).toHaveBeenCalledTimes(64 + 1); // the bound is still all there for probes of other places
        });

        // V8 cuts every stack at `Error.stackTraceLimit` frames (10 by default), counted from the top: the inner stack, deeper by the
        // wrapper's frames, is cut higher up the caller's path than the outer one, so their ENDS no longer line up.
        for (const limit of [10, 50, 100]) {
          it(`under Error.stackTraceLimit ${limit}: the same probe reached through callers of any depth is ONE probe`, async () => {
            const crash = await fresh();
            const v8 = Error as unknown as { stackTraceLimit: number }; // V8 only: core has no node types
            const saved = v8.stackTraceLimit;
            v8.stackTraceLimit = limit;
            try {
              const probe = (): void => crash.markSdkWrapper((thrower) => thrower());
              const deep = (n: number): void => (n === 0 ? probe() : deep(n - 1));
              for (let depth = 0; depth < 120; depth++) deep(depth);
            } finally {
              v8.stackTraceLimit = saved;
            }
            const blind = vi.fn((): StackFrame[] => []);
            crash.buildCrashJson(errorWith('Error', 'x', 'Error: x'), { parseStack: blind });
            expect(blind).toHaveBeenCalledTimes(1 + 1); // ONE probe pending (its outer), then the report's stack
          });
        }

        it('remembers at most 256 probes taken: past that, a repeat is bounded by the pending cap alone', async () => {
          const crash = await fresh();
          const wrappers = distinctWrappers(300);
          const take = (wrapper: (call: () => unknown) => unknown): void =>
            crash.markSdkWrapper((thrower) => wrapper(thrower));
          const pending = (): number => {
            const blind = vi.fn((): StackFrame[] => []);
            crash.buildCrashJson(errorWith('Error', 'x', 'Error: x'), { parseStack: blind });
            return blind.mock.calls.length - 1; // one outer parse per pending probe, then the report's own stack
          };
          for (const [i, wrapper] of wrappers.entries()) {
            take(wrapper);
            if (i % 50 === 49)
              crash.buildCrashJson(errorWith('Error', 'x', 'Error: x'), {
                parseStack: parseV8Stack,
              }); // resolve
          }
          crash.buildCrashJson(errorWith('Error', 'x', 'Error: x'), { parseStack: parseV8Stack });
          expect(pending()).toBe(0);
          take(wrappers[0] as (call: () => unknown) => unknown); // remembered (one of the first 256): a repeat
          take(wrappers[255] as (call: () => unknown) => unknown);
          expect(pending()).toBe(0);
          take(wrappers[256] as (call: () => unknown) => unknown); // past the bound: not remembered, so taken again
          expect(pending()).toBe(1);
        });
      });

      it('is resolved by the first report whose parser finds the probe; one that cannot keeps it for the next', () => {
        const other =
          (original: (...args: never[]) => unknown) =>
          (...args: never[]): unknown =>
            original(...args);
        markSdkWrapper((thrower) => other(thrower)());
        const error = thrownThrough(other(JSON.parse as never));
        buildCrashJson(error, { parseStack: () => [] }); // finds nothing: the probe stays pending
        // A parser that throws: the probe is contained (the report's own parse is not this test's concern).
        expect(() =>
          buildCrashJson(error, {
            parseStack: () => {
              throw new Error('parser');
            },
          }),
        ).toThrow('parser');
        expect(users(error).find(([, user]) => user)?.[0]).toBe('thrownThrough');
      });
    });

    describe("markSdkPatch: a patch whose original cannot be swapped for a thrower (a vendored library's)", () => {
      // A third-party patch around a native function: the original is held in its own closure, so the only way to see the patch's
      // frames is to make the NATIVE function throw through it.
      const patchOf =
        (original: (text: string) => unknown) =>
        (text: string): unknown =>
          original(text);
      const thrownThrough = (patched: (text: string) => unknown): unknown => {
        try {
          patched('{');
        } catch (error) {
          return error;
        }
        return undefined;
      };
      // Two microtask turns: the provoke's rejection is read by a reaction of its own.
      const settled = async (): Promise<void> => {
        await Promise.resolve();
        await Promise.resolve();
      };
      const firstUser = (error: unknown) =>
        (buildCrashJson(error, { parseStack: parseV8Stack }) as CrashJson).exception.frames.find(
          (f) => f.user,
        )?.data?.member;

      it("before registration the patch is the user's top frame; after provoking it, the application's caller is", () => {
        const patched = patchOf(JSON.parse as never);
        expect(firstUser(thrownThrough(patched))).not.toBe('thrownThrough');
        markSdkPatch(() => patched('{'));
        expect(firstUser(thrownThrough(patched))).toBe('thrownThrough');
      });

      it('a provoke that rejects instead: the rejection is read when it settles', async () => {
        // A native-like async method: it rejects with an error created synchronously, so the patch's frame IS on its stack.
        const syncReject = (text: string): Promise<unknown> => {
          try {
            return Promise.resolve(JSON.parse(text));
          } catch (error) {
            return Promise.reject(error);
          }
        };
        const patched = (text: string): Promise<unknown> => syncReject(text);
        const rejectedThrough = async (): Promise<unknown> => patched('{').catch((e: unknown) => e);
        expect(firstUser(await rejectedThrough())).toBe('syncReject');
        markSdkPatch(() => patched('{'));
        await settled();
        expect(firstUser(await rejectedThrough())).toBe('rejectedThrough');
      });

      it("a provoke's promise that is NOT an instance of the global Promise (zone.js replaced it): its rejection is read, and handled", async () => {
        const NativePromise = Promise;
        const syncReject = (text: string): Promise<unknown> => {
          try {
            return NativePromise.resolve(JSON.parse(text));
          } catch (error) {
            return NativePromise.reject(error); // a DOM method returns the NATIVE promise, whatever the page did to the global
          }
        };
        const patched = (text: string): Promise<unknown> => syncReject(text);
        const rejectedThrough = async (): Promise<unknown> => patched('{').catch((e: unknown) => e);
        const node = (globalThis as unknown as { process: NodeLikeProcess }).process;
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown): void => {
          unhandled.push(reason);
        };
        node.on('unhandledRejection', onUnhandled);
        class ZoneAwarePromise {} // no Symbol.hasInstance: a native promise is not an instance of it
        vi.stubGlobal('Promise', ZoneAwarePromise);
        try {
          markSdkPatch(() => patched('{'));
        } finally {
          vi.unstubAllGlobals();
        }
        await macrotask(NativePromise); // a macrotask: unhandled rejections are reported by then
        node.off('unhandledRejection', onUnhandled);
        expect(unhandled).toEqual([]);
        expect(firstUser(await rejectedThrough())).toBe('rejectedThrough');
      });

      it('reads any thenable, through its own `then`, called on it', async () => {
        const seen: unknown[] = [];
        const thenable = {
          // biome-ignore lint/suspicious/noThenProperty: a thenable that is no native promise is exactly what is under test
          then(this: unknown, onFulfilled: unknown, onRejected: (reason: unknown) => void) {
            seen.push(this, onFulfilled);
            onRejected('no stack');
          },
        };
        expect(() => markSdkPatch(() => thenable)).not.toThrow();
        expect(seen).toEqual([thenable, undefined]);
        expect(() =>
          markSdkPatch(() => ({
            // biome-ignore lint/suspicious/noThenProperty: a thenable that is no native promise is exactly what is under test
            get then(): never {
              throw new Error('hostile');
            },
          })),
        ).not.toThrow();
        // biome-ignore lint/suspicious/noThenProperty: a `then` that is not a function is exactly what is under test
        expect(() => markSdkPatch(() => ({ then: 5 }))).not.toThrow();
        const callable = Object.assign(() => undefined, {
          // biome-ignore lint/suspicious/noThenProperty: a thenable that is no native promise is exactly what is under test
          then(onFulfilled: unknown, onRejected: (reason: unknown) => void) {
            seen.push(onFulfilled);
            onRejected('no stack');
          },
        });
        markSdkPatch(() => callable); // a FUNCTION may be a thenable too
        expect(seen).toEqual([thenable, undefined, undefined]);
      });

      it('never throws: a provoke that does not throw, resolves, or throws a value without a stack registers nothing', async () => {
        expect(() => markSdkPatch(() => undefined)).not.toThrow();
        expect(() => markSdkPatch(() => Promise.resolve(1))).not.toThrow();
        expect(() =>
          markSdkPatch(() => {
            throw 'no stack';
          }),
        ).not.toThrow();
        expect(() => markSdkPatch(() => Promise.reject('no stack'))).not.toThrow();
        await settled(); // the rejected one is handled, never unhandled
      });

      describe('resolution (a fresh module per test: the registry is process-wide)', () => {
        const fresh = async () => {
          vi.resetModules();
          forgetSharedRegistries(); // the registries are process-wide (every copy of core shares them): start empty
          return import('./crash');
        };
        const at = (fn: string, file: string, line: number) => ({
          function: fn,
          file,
          line,
          column: 1,
        });

        it("registers every frame of the provoked error above the probe's caller, its TOP frame included", async () => {
          const crash = await fresh();
          crash.markSdkPatch(() => {
            throw new Error('provoked');
          });
          const answers = [
            [at('e', 'sdk.js', 9), at('i', 'sdk.js', 5)], // the probe function, then its caller
            [
              at('r', 'vendor.js', 1),
              at('c', 'sdk.js', 3),
              at('e', 'sdk.js', 4),
              at('i', 'sdk.js', 5),
            ],
          ];
          crash.buildCrashJson(errorWith('Error', 'x', 'Error: x'), {
            parseStack: (): StackFrame[] => answers.shift() ?? [],
          });
          expect(
            [at('r', 'vendor.js', 1), at('c', 'sdk.js', 3), at('e', 'sdk.js', 4)].map((f) =>
              crash.isUserFrame(f),
            ),
          ).toEqual([false, false, true]);
        });

        it('a provoke that throws nothing, or a value without a stack, leaves nothing pending', async () => {
          const crash = await fresh();
          crash.markSdkPatch(() => undefined);
          crash.markSdkPatch(() => {
            throw 'no stack';
          });
          crash.markSdkPatch(() => {
            throw { stack: 42 };
          });
          const parse = vi.fn((): StackFrame[] => []);
          crash.buildCrashJson(errorWith('Error', 'x', 'Error: x'), { parseStack: parse });
          expect(parse).toHaveBeenCalledTimes(1); // the report's own stack only
        });

        it('shares the 64-probe bound with markSdkWrapper', async () => {
          const crash = await fresh();
          for (const wrapper of distinctWrappers(65))
            crash.markSdkPatch(() =>
              wrapper(() => {
                throw new Error('provoked');
              }),
            );
          const parse = vi.fn((): StackFrame[] => []);
          crash.buildCrashJson(errorWith('Error', 'x', 'Error: x'), { parseStack: parse });
          expect(parse).toHaveBeenCalledTimes(64 + 1);
        });
      });
    });

    it('a frame registered with a line but NO column is ignored too: it would take every column of that line', () => {
      const file = 'https://cdn.test/line-only.js';
      markSdkFrames([{ function: 'g', file, line: 5 }]);
      const crash = buildCrashJson(errorWith('Error', 'x', 'Error: x'), {
        parseStack: () => [
          { function: 'h', file, line: 5 },
          { function: 'i', file, line: 5, column: 9 },
        ],
      }) as CrashJson;
      expect(crash.exception.frames.map((f) => f.user)).toEqual([true, true]);
    });

    it("the SDK's packages as bundlers name them: Vite pre-bundled deps and webpack vendor chunks", () => {
      const frames = framesOf(
        [
          'Error: x',
          '    at a (http://localhost:5173/node_modules/.vite/deps/@bugsee_browser.js?v=1a2b3c:100:5)',
          '    at b (http://localhost:5173/node_modules/.vite/deps_temp_9f8e/@bugsee_core.js:1:1)',
          '    at c (http://localhost:5173/node_modules/.vite/deps/%40bugsee_browser.js:1:1)',
          '    at d (http://localhost:3000/static/js/vendors-node_modules_bugsee_browser_dist_index_js.chunk.js:1:1)',
          '    at e (http://localhost:3000/_next/static/chunks/vendors-node_modules_Bugsee_core_dist_index_mjs.js:1:1)',
          // A hyphenated package name, a subpath export, and Turbopack's chunk (named by the path its modules share).
          '    at f (http://localhost:3000/static/js/vendors-node_modules_bugsee_browser-utils_dist_index_js.chunk.js:1:1)',
          '    at g (http://localhost:5173/node_modules/.vite/deps/@bugsee_replay-canvas.js:1:1)',
          '    at h (http://localhost:5173/node_modules/.vite/deps/@bugsee_electron_renderer.js:1:1)',
          '    at i (http://localhost:3000/_next/static/chunks/node_modules_%40bugsee_bugsee_index_mjs_1a2b3c.js:1:1)',
        ].join('\n'),
      );
      expect(frames.map((f) => f.user)).toEqual(Array(9).fill(false));
    });

    it("never a CUSTOMER's own package or chunk that only mentions bugsee", () => {
      const frames = framesOf(
        [
          'Error: x',
          '    at a (http://localhost:5173/node_modules/.vite/deps/bugsee-wrapper.js:1:1)', // unscoped `bugsee-wrapper`
          '    at b (http://localhost:5173/node_modules/.vite/deps/@acme_bugsee-helpers.js:1:1)', // `@acme/bugsee-helpers`
          '    at c (http://localhost:5173/src/deps/@bugsee_notes.js:1:1)', // not Vite's deps directory
          '    at d (http://localhost:3000/static/js/vendors-node_modules_bugsee-tools_index_js.chunk.js:1:1)', // unscoped `bugsee-tools`
          '    at e (http://localhost:3000/static/js/src_app_js-vendors-node_modules_bugsee_x_js.chunk.js:1:1)', // a chunk with app code first
          '    at f (http://localhost:3000/static/js/node_modules_bugsee_browser_dist_index_js-src_app_js.chunk.js:1:1)', // webpack, mixed
          // Webpack drops a scope's `@`, so an UNSCOPED package named `bugsee` (or `bugsee_fan`) looks like ours but for its name.
          '    at g (http://localhost:3000/static/js/vendors-node_modules_bugsee_index_js.chunk.js:1:1)', // unscoped `bugsee`
          '    at h (http://localhost:3000/static/js/vendors-node_modules_bugsee_fan_x_js.chunk.js:1:1)', // unscoped `bugsee_fan`
          '    at i (http://localhost:5173/node_modules/.vite/deps/@bugseefan_x.js:1:1)', // `@bugseefan/x`
          '    at j (http://localhost:5173/node_modules/.vite/deps/@bugsee_fan_x.js:1:1)', // `@bugsee_fan/x`, another scope
          '    at k (http://localhost:3000/_next/static/chunks/node_modules_%40bugsee_fan_x_index_mjs_1a2b3c.js:1:1)', // the same, Turbopack
          '    at l (http://localhost:3000/static/js/vendors-node_modules_bugsee_corex_index_js.chunk.js:1:1)', // a name that only starts like ours
        ].join('\n'),
      );
      expect(frames.map((f) => f.user)).toEqual(Array(12).fill(true));
    });
  });

  describe('non-Error throwables', () => {
    // JS code throws non-Errors routinely, and `logException` accepts them. They used to produce NO
    // crash.json at all, so the uploaded bundle had a summary and nothing else and the backend
    // answered "Crash data for the issue was not found" — an issue that exists, is counted, and
    // cannot be acted on. A synthetic exception keeps the report usable.
    it.each([
      ['a string throwable', 'String', 'a string throwable'],
      [42, 'Number', '42'],
      [true, 'Boolean', 'true'],
      [null, 'Null', 'null'],
      [undefined, 'Undefined', 'undefined'],
      [Symbol.iterator, 'Symbol', 'Symbol(Symbol.iterator)'],
    ])('synthesises an exception for %s', (value, name, reason) => {
      const crash = buildCrashJson(value);
      expect(crash?.exception.name).toBe(name);
      expect(crash?.exception.reason).toBe(reason);
      expect(crash?.exception_type).toBe('error');
    });

    it('carries the CALLER\u2019s frames when given a synthetic call site', () => {
      // `frames: []` cost more than a location. The backend only emits grouping signatures when it
      // has a top frame (worker/crash/managed/common.py:88), so every occurrence of the same
      // `logException('...')` became a NEW issue \u2014 SBROWSER-32/35/38/41, one event each.
      const frames = [
        { file: 'app.js', line: 10, column: 2, function: 'checkout' },
        { file: 'app.js', line: 3, column: 1, function: 'main' },
      ];
      const crash = buildCrashJson('a string throwable', { syntheticFrames: frames });
      // Converted through the same path a real Error's frames take, so they are indistinguishable
      // downstream — `trace` for the symbolicator, `data` for the backend's location/signature.
      expect(crash?.exception.frames?.[0]?.data).toEqual({
        source: 'app.js',
        member: 'checkout',
        line: 10,
        column: 2,
      });
      expect(crash?.exception.frames?.[0]?.trace).toBe('at checkout (app.js:10:2)');
      expect(crash?.exception.frames).toHaveLength(2);
    });

    it('still synthesises an exception when no call site could be captured', () => {
      // The capture is best-effort; losing it must not lose the crash.
      const crash = buildCrashJson('a string throwable', { syntheticFrames: [] });
      expect(crash?.exception.name).toBe('String');
      // ...but a frameless report has no grouping signature, so it carries a marker frame named by the reason.
      expect(crash?.exception.frames).toHaveLength(1);
    });

    // A stackless rejection (an extension's `Promise.reject('Object Not Found Matching Id:2...')`) has no call site either: BW-3..BW-50 were
    // 48 one-event issues titled "String at Unknown location". The reason stands in as the only locator, so equal reasons group and
    // different reasons stay apart.
    it('gives a frameless non-Error a marker frame named by its reason', () => {
      const crash = buildCrashJson(
        'Object Not Found Matching Id:2, MethodName:update, ParamCount:4',
      );
      expect(crash?.exception.frames).toHaveLength(1);
      expect(crash?.exception.frames?.[0]?.data).toEqual({
        member: 'Object Not Found Matching Id:2, MethodName:update, ParamCount:4',
      });
      expect(crash?.exception.frames?.[0]?.trace).toBe(
        'at Object Not Found Matching Id:2, MethodName:update, ParamCount:4 (<unknown>)',
      );
    });

    it('clips an overlong reason in the marker frame', () => {
      const crash = buildCrashJson('x'.repeat(5000));
      const member = crash?.exception.frames?.[0]?.data?.member ?? '';
      expect(member.length).toBeGreaterThan(10);
      expect(member.length).toBeLessThan(1000);
      expect(member.endsWith('\u2026')).toBe(true);
    });

    it('adds no marker frame when real frames exist', () => {
      const crash = buildCrashJson('boom', {
        syntheticFrames: [{ file: 'app.js', line: 1, column: 1, function: 'f' }],
      });
      expect(crash?.exception.frames).toHaveLength(1);
      expect(crash?.exception.frames?.[0]?.data?.member).toBe('f');
    });

    it('does NOT put synthetic frames on a real Error \u2014 it has its own', () => {
      const real = new Error('boom');
      const crash = buildCrashJson(real, {
        syntheticFrames: [{ file: 'wrong.js', line: 1, column: 1, function: 'nope' }],
      });
      expect(crash?.exception.frames?.some((f) => f.data?.member === 'nope')).toBe(false);
    });

    it('renders a plain object with no message as JSON, so its fields survive', () => {
      const crash = buildCrashJson({ code: 'E_SCENARIO', status: 503 });
      expect(crash?.exception.name).toBe('Object');
      expect(crash?.exception.reason).toBe('{"code":"E_SCENARIO","status":503}');
    });

    it("prefers a thrown object's own `message` over the JSON rendering", () => {
      const crash = buildCrashJson({ code: 'E_SCENARIO', message: 'object throwable' });
      expect(crash?.exception.reason).toBe('object throwable');
    });

    it("uses a thrown object's own `name`/`message` when it has them (an Error-like)", () => {
      const crash = buildCrashJson({ name: 'HttpError', message: 'timeout' });
      expect(crash?.exception.name).toBe('HttpError');
      expect(crash?.exception.reason).toBe('timeout');
    });

    it('survives a value that cannot be stringified', () => {
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      const crash = buildCrashJson(circular);
      expect(crash?.exception.name).toBe('Object');
      expect(typeof crash?.exception.reason).toBe('string'); // rendered, not thrown on
    });

    it('carries the class name of a thrown non-Error instance', () => {
      class Boom {}
      expect(buildCrashJson(new Boom())?.exception.name).toBe('Boom');
    });

    describe("a non-Error object's `name` is application DATA: it is named by its class (privacy, and a stable grouping key)", () => {
      const named = (value: unknown) => {
        const crash = buildCrashJson(value);
        return {
          name: crash.exception.name,
          marker: crash.exception.frames[0]?.data?.member,
          summary: describeThrown(value),
        };
      };

      it('a File is named File, never by its file name', () => {
        // The runtime's File (core carries no DOM types).
        const { File } = globalThis as unknown as {
          File: new (bits: string[], name: string) => object;
        };
        const file = new File(['x'], 'passport_john_smith.pdf');
        expect(named(file)).toEqual({ name: 'File', marker: 'File', summary: 'File' });
      });

      it('a DOM element (a `name` accessor: the form field) and a class with a `name` getter are named by their class', () => {
        class HTMLInputElement {
          get name(): string {
            return 'ssn';
          }
        }
        class Person {
          get name(): string {
            return 'Jane Doe';
          }
        }
        expect(named(new HTMLInputElement())).toMatchObject({
          name: 'HTMLInputElement',
          marker: 'HTMLInputElement',
        });
        expect(named(new Person())).toMatchObject({ name: 'Person', marker: 'Person' });
        expect(JSON.stringify(buildCrashJson(new Person()))).not.toContain('Jane Doe');
      });

      it('a class instance with an own identifier `name` FIELD keeps it: a (minified) class name would regroup every deploy', () => {
        // What a bundler leaves of `class ApiError { name = 'ApiError' }`: the class is `e`, the field survives.
        const e = class {
          name = 'ApiError';
          status = 503;
        };
        expect(buildCrashJson(new e()).exception.name).toBe('ApiError');
        class Customer {
          name = 'Jane Doe'; // not identifier-shaped: data, so the class names it
          message = 'over quota';
        }
        expect(buildCrashJson(new Customer()).exception.name).toBe('Customer');
        expect(describeThrown(new Customer())).toBe('Customer: over quota');
      });

      it('a plain object keeps an identifier `name` of at most 64 characters, message or not: a serialised error', () => {
        expect(buildCrashJson({ name: 'ValidationError', message: 'x' }).exception.name).toBe(
          'ValidationError',
        );
        expect(buildCrashJson({ name: 'ValidationError' }).exception.name).toBe('ValidationError');
        const bare = Object.assign(Object.create(null) as object, {
          name: 'NS_ERROR_FAILURE',
          message: '',
        });
        expect(buildCrashJson(bare).exception.name).toBe('NS_ERROR_FAILURE');
        const foreign = runInNewContext("({ name: 'RemoteError', message: 'x' })");
        expect(buildCrashJson(foreign).exception.name).toBe('RemoteError'); // any realm's plain object
        expect(buildCrashJson({ name: `E${'x'.repeat(63)}` }).exception.name).toHaveLength(64);
      });

      it('a REAL error keeps its name verbatim up to 64 characters; a longer one (a blob, not a class name) is named by its class', () => {
        const at64 = new Error('x');
        at64.name = `Request failed: ${'x'.repeat(64 - 'Request failed: '.length)}`; // free text is the developer's own
        expect(buildCrashJson(at64).exception.name).toBe(at64.name);
        expect(at64.name).toHaveLength(64);
        const over = new TypeError('x');
        over.name = 'x'.repeat(65);
        expect(buildCrashJson(over).exception.name).toBe('TypeError');
        class ApiError extends Error {}
        const blob = new ApiError('x');
        blob.name = JSON.stringify({
          user: 'jane@x.com',
          items: Array.from({ length: 20 }, (_, i) => i),
        });
        expect(buildCrashJson(blob).exception.name).toBe('ApiError');
        expect(JSON.stringify(buildCrashJson(blob))).not.toContain('jane@x.com');
        expect(errorName(blob)).toBe('ApiError'); // the summary's name agrees
      });

      it('the residual risk, by design: a single-word own `name` is kept even when it is a first name', () => {
        // Documented (async-origin-capture.md section 15): shape cannot tell `{ name: 'Jane' }` from `{ name: 'Timeout' }`.
        expect(buildCrashJson({ name: 'Jane' }).exception.name).toBe('Jane');
      });

      it('privacy probes: an e-mail, a full name, a file name, a long or empty name, a non-string and an accessor are named by class', () => {
        for (const name of [
          'jane@x.com',
          'Jane Doe',
          'passport.pdf',
          `E${'x'.repeat(64)}`,
          '',
          '1abc',
        ]) {
          expect(buildCrashJson({ name, message: 'x' }).exception.name, name).toBe('Object');
        }
        expect(buildCrashJson({ name: 42, message: 'x' }).exception.name).toBe('Object');
        const accessor = { message: 'x' };
        Object.defineProperty(accessor, 'name', { get: () => 'Secret', enumerable: true });
        expect(buildCrashJson(accessor).exception.name).toBe('Object');
        class Inherited {}
        (Inherited.prototype as { name?: string }).name = 'Secret'; // inherited, not own
        expect(buildCrashJson(new Inherited()).exception.name).toBe('Inherited');
        const crash = JSON.stringify(buildCrashJson({ name: 'jane@x.com', message: 'x' }));
        expect(crash).not.toContain('jane@x.com');
      });

      it('an object only SHAPED like an error ({ message, stack }) gets the same shape and length clip on its name', () => {
        const stack = 'Error: x\n    at f (/app/a.js:1:2)';
        expect(buildCrashJson({ name: 'Jane Doe', message: 'x', stack }).exception.name).toBe(
          'Error',
        );
        expect(buildCrashJson({ name: 'x'.repeat(65), message: 'x', stack }).exception.name).toBe(
          'Error',
        );
        expect(buildCrashJson({ name: 'TypeError', message: 'x', stack }).exception.name).toBe(
          'TypeError',
        );
        // A REAL error keeps its name verbatim (an Error's name is the developer's, not application data).
        const real = new Error('x');
        real.name = 'Error [ERR_HTTP_HEADERS_SENT]';
        expect(buildCrashJson(real).exception.name).toBe('Error [ERR_HTTP_HEADERS_SENT]');
      });

      it('a hostile object (a throwing descriptor trap) is named by the engine tag, never thrown on', () => {
        const hostile = new Proxy(
          { name: 'Secret', message: 'x' },
          {
            getOwnPropertyDescriptor() {
              throw new Error('trap');
            },
          },
        );
        expect(buildCrashJson(hostile).exception.name).toBe('Object');
      });
    });

    it('honours `handled`, exactly as it does for an Error', () => {
      expect(buildCrashJson('x', { handled: true })?.handled).toBe(true);
      expect(buildCrashJson('x')?.handled).toBe(false);
    });
  });

  it('omits reason when the error has no message', () => {
    const err = errorWith('Error', '', 'Error\n    at f (a.js:1:1)');
    expect(buildCrashJson(err, { parseStack: parseV8Stack })?.exception.reason).toBeUndefined();
  });

  it('defaults the name to Error when absent', () => {
    const err = errorWith('', 'x', 'Error: x\n    at f (a.js:1:1)');
    expect(buildCrashJson(err, { parseStack: parseV8Stack })?.exception.name).toBe('Error');
  });

  it('handles an error with no stack (a marker frame named by the message)', () => {
    const err = errorWith('Error', 'x', undefined);
    // default parseStack (parseV8Stack) + default global — a bare env has no injected debug-ids.
    expect(buildCrashJson(err)?.exception.frames.map((f) => f.data?.member)).toEqual(['x']);
  });

  it('omits data for a frame with no scrubbable fields (custom parser) + renders a bare trace', () => {
    const emptyParser = (_stack: string): StackFrame[] => [{}];
    const err = errorWith('Error', 'x', 'whatever');
    const f = buildCrashJson(err, { parseStack: emptyParser })?.exception.frames[0];
    expect(f?.data).toBeUndefined();
    expect(f?.trace).toBe('at <anonymous> (<unknown>)');
    expect(f?.user).toBe(true);
  });
});

// WAVE 5.4(a) — the `source_*` provenance triple, so a crash.json is SELF-DESCRIBING.
//
// The backend picks a per-SDK crash processor. It used to read `environment.sdk.type` back out of the
// PERSISTED recording, which made JS routing depend on a field the appserver's schema silently dropped —
// every JS crash reached the generic `managed` processor instead. The appserver schema is now fixed, but
// the deeper problem is structural and the fallback cannot solve it: `crash.json` and `environment` do not
// travel together. On the resymbolication path the crash is read from object storage while the environment
// comes from a separate database read, so a crash that carries no provenance of its own is unroutable
// whenever that environment is missing or partial.
//
// Rust already emits the triple; this is the JS adoption. Per report-bundle-structure:
//   - `source_sdk`      — the routing key. Consumers branch on it BEFORE looking at platform.type.
//   - `source_platform` — the platform fallback when the fetched environment carries none.
//   - `source_arch`     — OMITTED here. The MIRROR RULE says a producer emits only what its environment
//                         already states, and the JS SDK reports no `hardware.arch` at all. Inventing one
//                         would reintroduce exactly the drift the triple exists to eliminate.
//
// The mirror rule is also why this is a stamping step over the built environment rather than a probe:
// both values are COPIES of what `request.json` emits, so the two cannot disagree by construction.
describe('stampCrashProvenance', () => {
  const env: EnvironmentEnvelope = {
    platform: { type: 'node', version: '22.1.0' },
    runtime: { type: 'node', version: '' },
    sdk: { version: '1.2.3', type: 'javascript' },
  };
  const crash: CrashJson = {
    exception_type: 'error',
    ndkCrash: false,
    handled: false,
    exception: { name: 'TypeError', frames: [] },
  };

  it('emits source_sdk javascript for the SDK’s own environment', () => {
    expect(stampCrashProvenance(crash, env).source_sdk).toBe('javascript');
  });

  it('COPIES source_sdk out of the environment rather than hard-coding the literal', () => {
    // `EnvironmentEnvelope.sdk.type` is typed as the literal 'javascript', so no honest fixture can hold a
    // different value and the assertion above passes just as happily against `source_sdk: 'javascript'`
    // written inline — verified by injecting exactly that, which survived every other test in this file.
    //
    // The cast is the point: it forces the one question the type system hides. If the family string ever
    // gains a second value (an Electron-specific tag, a wrapper SDK identifying itself), a hard-coded stamp
    // silently keeps claiming 'javascript' and the crash routes to the wrong processor — the exact class of
    // failure the mirror rule exists to prevent.
    const future = {
      ...env,
      sdk: { ...env.sdk, type: 'javascript-next' },
    } as unknown as EnvironmentEnvelope;
    expect(stampCrashProvenance(crash, future).source_sdk).toBe('javascript-next');
  });

  it('copies source_platform from the environment', () => {
    expect(stampCrashProvenance(crash, env).source_platform).toBe('node');
  });

  it('tracks the platform per runtime instead of assuming one', () => {
    // The value is a copy, so every runtime the SDK supports must come through as ITSELF. A constant here
    // would satisfy the two assertions above while making the field useless as a platform fallback.
    const platforms = ['web', 'electron-renderer', 'workers', 'service-worker'] as const;
    for (const type of platforms) {
      const scoped: EnvironmentEnvelope = { ...env, platform: { type, version: '1' } };
      expect(stampCrashProvenance(crash, scoped).source_platform).toBe(type);
    }
  });

  it('omits source_arch — the JS SDK reports no hardware.arch to mirror', () => {
    expect(stampCrashProvenance(crash, env)).not.toHaveProperty('source_arch');
  });

  it('preserves every field of the crash it stamps', () => {
    // Provenance is ADDITIVE. Dropping the exception while adding the markers would produce a document
    // that routes perfectly and symbolicates nothing.
    expect(stampCrashProvenance(crash, env)).toMatchObject(crash);
  });

  it('does not mutate the crash it was given', () => {
    // The Report holds this object, and a report can be assembled more than once (recovery re-assembles a
    // drained capture). Stamping in place would make the second assembly read a mutated input.
    // JSON round-trip rather than structuredClone: core compiles with no DOM/Node lib.
    const original = JSON.parse(JSON.stringify(crash)) as CrashJson;
    stampCrashProvenance(crash, env);
    expect(crash).toEqual(original);
  });

  it('stamps a NATIVE crash the same way, keeping its minidump reference', () => {
    // The native variant is a different shape (no `exception`, carries `minidumpFile`) and routes through
    // the same branch — a JS/Electron Crashpad dump is claimed by `javascript.process_crash_report`.
    const native: NativeCrashJson = {
      exception_type: 'native',
      ndkCrash: true,
      minidumpFile: 'dump-1.dmp',
    };
    const stamped = stampCrashProvenance(native, {
      ...env,
      platform: { type: 'electron-main', version: '30' },
      runtime: { type: 'electron-main', version: '' },
    });
    expect(stamped.source_sdk).toBe('javascript');
    expect(stamped.source_platform).toBe('electron-main');
    expect(stamped.minidumpFile).toBe('dump-1.dmp');
  });
});

describe('toCrashFrame — local variables', () => {
  it("carries a frame's captured locals onto the wire", () => {
    // Locals are the single biggest step-change in debuggability a crash report can carry: "it threw"
    // becomes "it threw with orderId=null". They are captured by the node tier behind an explicit
    // opt-in, and this is the field they ride in.
    const [frame] = buildCrashJson(
      errorWith('Error', 'boom', 'Error: boom\n    at checkout (/app/src/checkout.js:9:3)'),
      {
        parseStack: () => [
          {
            file: '/app/src/checkout.js',
            line: 9,
            column: 3,
            function: 'checkout',
            variables: { orderId: 'null', retries: '3' },
          },
        ],
      },
    ).exception.frames;
    expect(frame?.variables).toEqual({ orderId: 'null', retries: '3' });
  });

  it("carries a frame's source context onto the wire", () => {
    const [frame] = buildCrashJson(
      errorWith('Error', 'boom', 'Error: boom\n    at checkout (/app/src/checkout.js:9:3)'),
      {
        parseStack: () => [
          {
            file: '/app/src/checkout.js',
            line: 9,
            column: 3,
            function: 'checkout',
            context: { pre: ['const o = load();'], line: 'o.total()', post: ['return o;'] },
          },
        ],
      },
    ).exception.frames;
    expect(frame?.context).toEqual({
      pre: ['const o = load();'],
      line: 'o.total()',
      post: ['return o;'],
    });
  });

  it('omits the field entirely when nothing was captured', () => {
    // Absent, not `{}`: an empty object on every frame of every crash is pure wire weight, and it also
    // reads as "we looked and there were no locals" rather than "we did not look".
    const [frame] = buildCrashJson(
      errorWith('Error', 'boom', 'Error: boom\n    at checkout (/app/src/checkout.js:9:3)'),
      {
        parseStack: () => [
          { file: '/app/src/checkout.js', line: 9, column: 3, function: 'checkout' },
        ],
      },
    ).exception.frames;
    expect(frame).not.toHaveProperty('variables');
    expect(frame).not.toHaveProperty('context');
  });
});

describe('buildCrashJson — the frame enrichment seam', () => {
  it('lets the platform attach locals to the frames it recognises', () => {
    const err = errorWith(
      'Error',
      'boom',
      'Error: boom\n    at checkout (/app/src/checkout.js:9:3)',
    );
    const crash = buildCrashJson(err, {
      parseStack: parseV8Stack,
      enrichFrames: (error, frames) =>
        frames.map((f) => (error === err ? { ...f, variables: { orderId: 'null' } } : f)),
    });
    expect(crash?.exception.frames[0]?.variables).toEqual({ orderId: 'null' });
  });

  it('enriches the frames of a thrown NON-Error too', () => {
    // A non-Error takes the synthetic path, which used to hand `syntheticFrames` straight to the wire
    // without ever offering them to the enricher — so `logException('payment failed')` could carry
    // neither locals nor source context, on the one path where the frames are the CALLER's and a
    // report-site capture lines up with them exactly.
    const crash = buildCrashJson('payment failed', {
      syntheticFrames: [{ function: 'checkout', file: './src/checkout.js', line: 9, column: 3 }],
      enrichFrames: (error, frames) =>
        frames.map((f) => ({ ...f, variables: { thrown: String(error) } })),
    });
    expect(crash?.exception.frames[0]?.variables).toEqual({ thrown: 'payment failed' });
    expect(crash?.exception.name).toBe('String'); // and it is still the synthetic exception
  });

  it('offers a non-Error with no frames to the enricher, so it can SUPPLY them (the call site of a cross-realm DOMException)', () => {
    // Async-origin capture exists to supply frames where there are none, and no frames means no grouping signature at all.
    const callSite: StackFrame[] = [
      { function: 'startPlayback', file: 'a.js', line: 4, column: 2, origin: 'call' },
    ];
    const seen: Array<{ frames: number; depth: number | undefined }> = [];
    const crash = buildCrashJson(
      { name: 'NotSupportedError' },
      {
        enrichFrames: (_e, frames, info) => {
          seen.push({ frames: frames.length, depth: info?.depth });
          return frames.length > 0 ? frames : callSite;
        },
      },
    );
    expect(seen).toEqual([{ frames: 0, depth: 0 }]);
    expect(crash.exception.frames.map((f) => [f.trace, f.origin])).toEqual([
      ['at startPlayback (a.js:4:2)', 'call'],
    ]);
  });

  it('a non-Error the enricher has nothing for gets only the reason marker frame', () => {
    const enrich = vi.fn((_e: unknown, frames: StackFrame[]) => frames);
    const frames = buildCrashJson('bare', { enrichFrames: enrich }).exception.frames;
    expect(frames?.map((f) => f.data?.member)).toEqual(['bare']);
    expect(enrich).toHaveBeenCalledTimes(1);
  });

  it("runs the enricher for each exception in the CAUSE chain, with that link's own error", () => {
    // The frames that matter are usually the original cause's — "which value was it, three throws ago"
    // is exactly what a stack alone cannot answer.
    const cause = errorWith('Error', 'inner', 'Error: inner\n    at load (/app/src/db.js:4:1)');
    const outer = errorWith('Error', 'outer', 'Error: outer\n    at handler (/app/src/api.js:8:1)');
    (outer as { cause?: unknown }).cause = cause;
    const crash = buildCrashJson(outer, {
      parseStack: parseV8Stack,
      enrichFrames: (error, frames) =>
        frames.map((f) => ({ ...f, variables: { from: (error as Error).message } })),
    });
    expect(crash?.exception.frames[0]?.variables).toEqual({ from: 'outer' });
    expect(crash?.exception.cause?.frames[0]?.variables).toEqual({ from: 'inner' });
  });
});

describe('composeFrameEnrichers', () => {
  it('returns undefined for an empty list, so nothing is wired at all', () => {
    // Not an identity function: a platform that enabled nothing should pass no `enrichFrames`, leaving
    // the crash path on its original array rather than mapping it for no reason.
    expect(composeFrameEnrichers([])).toBeUndefined();
  });

  it('chains left to right, each seeing what the previous added', () => {
    const enrich = composeFrameEnrichers([
      (_e, frames) => frames.map((f) => ({ ...f, variables: { a: '1' } })),
      (_e, frames) => frames.map((f) => ({ ...f, context: { line: String(f.variables?.a) } })),
    ]);
    expect(enrich?.(new Error('x'), [{ file: 'a.js', line: 1 }])).toEqual([
      { file: 'a.js', line: 1, variables: { a: '1' }, context: { line: '1' } },
    ]);
  });

  it('forwards the report position (depth) to every enricher, so an enricher composed with others still knows a cause from the reported error', () => {
    const depths: Array<number | undefined> = [];
    const enrich = composeFrameEnrichers([
      (_e, f, info) => {
        depths.push(info?.depth);
        return f;
      },
      (_e, f, info) => {
        depths.push(info?.depth);
        return f;
      },
    ]);
    enrich?.(new Error('x'), [], { depth: 2 });
    expect(depths).toEqual([2, 2]);
  });

  it('passes the same error to every enricher', () => {
    const seen: unknown[] = [];
    const err = new Error('x');
    composeFrameEnrichers([
      (e, f) => {
        seen.push(e);
        return f;
      },
      (e, f) => {
        seen.push(e);
        return f;
      },
    ])?.(err, []);
    expect(seen).toEqual([err, err]);
  });
});

describe('applyExceptionOptions skipFrames clamp', () => {
  const crashWith = (n: number): CrashJson => {
    const err = errorWith(
      'Error',
      'x',
      `Error: x\n${Array.from({ length: n }, (_, i) => `    at f${i} (a.js:${i + 1}:1)`).join('\n')}`,
    );
    return buildCrashJson(err, { parseStack: parseV8Stack });
  };

  it('never hides the last frame and tolerates a missing sink', () => {
    const crash = applyExceptionOptions(crashWith(3), { skipFrames: 10 });
    expect(crash.exception.frames.map((f) => f.hidden)).toEqual([true, true, undefined]);
  });

  it('reports the clamp once through the sink', () => {
    const sink = vi.fn();
    applyExceptionOptions(crashWith(3), { skipFrames: 3 }, sink);
    expect(sink).toHaveBeenCalledTimes(1);
    applyExceptionOptions(crashWith(3), { skipFrames: 2 }, sink);
    expect(sink).toHaveBeenCalledTimes(1);
  });
});

describe('toCrashFrame — call-site origin', () => {
  const crashFrames = (frames: StackFrame[]) =>
    buildCrashJson(errorWith('Error', 'boom', 'Error: boom\n    at x (a.js:1:1)'), {
      parseStack: () => frames,
    }).exception.frames;

  it("carries a frame's `origin: 'call'` onto the wire", () => {
    // An async platform rejection has no thrown stack; the SDK records where the API was CALLED. The
    // viewer must be able to tell that frame from a thrown one, so the marker rides the wire frame.
    const [frame] = crashFrames([
      { file: 'a.js', line: 3, column: 5, function: 'play', origin: 'call' },
    ]);
    expect(frame?.origin).toBe('call');
  });

  it('leaves the field off an ordinary thrown frame', () => {
    const [frame] = crashFrames([{ file: 'a.js', line: 3, column: 5 }]);
    expect(frame).not.toHaveProperty('origin');
  });
});

describe('labels for a value with no message and no name (never empty, never its contents)', () => {
  // Firefox's XPCOM `Exception`: prototype accessors only, `[object Exception]`, not an Error.
  class Exception {
    readonly #f: { name: string; message: string; result: number; stack?: string };
    constructor(f: { name: string; message: string; result: number; stack?: string }) {
      this.#f = f;
    }
    get name(): string {
      return this.#f.name;
    }
    get message(): string {
      return this.#f.message;
    }
    get result(): number {
      return this.#f.result;
    }
    get stack(): string | undefined {
      return this.#f.stack;
    }
    get [Symbol.toStringTag](): string {
      return 'Exception';
    }
  }
  const nameless = (stack?: string) =>
    new Exception({
      name: '',
      message: '',
      result: 0xc1f30001,
      ...(stack !== undefined ? { stack } : {}),
    });

  it('an empty object or array says nothing in JSON: its class is the reason-less label', () => {
    expect(describeThrown({})).toBe('Object');
    expect(describeThrown([])).toBe('Array');
    expect(describeThrown(Object.create(null))).toBe('Object');
    class Widget {}
    expect(describeThrown(new Widget())).toBe('Widget');
    const crash = buildCrashJson({});
    expect(crash.exception.name).toBe('Object');
    expect(crash.exception).not.toHaveProperty('reason');
    expect(crash.exception.frames.map((f) => f.trace)).toEqual(['at Object (<unknown>)']);
  });

  it('a blank thrown string is summarised by its type, never as empty (its marker is "<thrown an empty string>")', () => {
    expect(describeThrown('')).toBe('String');
    expect(describeThrown(' \n\t')).toBe('String');
    expect(describeThrown(' x ')).toBe(' x '); // text is never trimmed otherwise
    expect(buildCrashJson('').exception.frames[0]?.data?.member).toBe('<thrown an empty string>');
  });

  it('an object WITH content keeps its JSON (unchanged)', () => {
    expect(describeThrown({ code: 'E1' })).toBe('Object: {"code":"E1"}');
  });

  it('a nameless XPCOM Exception is named by its class and nsresult, stable across events', () => {
    expect(describeThrown(nameless())).toBe('Exception 0xc1f30001');
    expect(describeThrown(nameless())).toBe(describeThrown(nameless()));
    const crash = buildCrashJson(nameless());
    expect(crash.exception.name).toBe('Exception 0xc1f30001');
    expect(crash.exception.frames[0]?.trace).toBe('at Exception 0xc1f30001 (<unknown>)');
    // A NAMED one (the usual case) keeps its NS_ERROR_* name; no nsresult then.
    const named = new Exception({ name: 'NS_ERROR_FAILURE', message: '', result: 0x80004005 });
    expect(describeThrown(named)).toBe('NS_ERROR_FAILURE');
    // A `result` on anything that is not an Exception is not an nsresult.
    expect(describeThrown({ result: 5, toJSON: () => ({}) })).toBe('Object');
    // Formatting: unsigned, eight hex digits; a missing or non-integer result adds nothing.
    const code = (result: unknown) =>
      describeThrown(new Exception({ name: '', message: '', result: result as number }));
    expect(code(5)).toBe('Exception 0x00000005');
    expect(code(-1041039359)).toBe('Exception 0xc1f30001');
    expect(code(undefined)).toBe('Exception');
    expect(code(1.5)).toBe('Exception');
  });

  it('an object whose class is only in its toStringTag is named by it (a module namespace, a host object)', () => {
    expect(describeThrown({ [Symbol.toStringTag]: 'Module' })).toBe('Module');
  });

  it('errorSummary: the message, else the name, else the class (an error-like is never summarised as empty)', () => {
    expect(errorSummary(new TypeError('m'))).toBe('m');
    const unnamed = new TypeError('');
    unnamed.name = '';
    expect(errorSummary(unnamed)).toBe('TypeError');
    expect(errorSummary(Object.assign(new Error(''), { name: 'AbortError' }))).toBe('AbortError');
    // A serialised `{ message, stack }` has no class of its own: `Error`, as its crash name says.
    expect(errorSummary({ message: '', stack: '' })).toBe('Error');
    expect(errorSummary(nameless(''))).toBe('Exception 0xc1f30001');
  });

  it('errorName is what buildException names an error-like with an empty name', () => {
    expect(errorName({ message: '', stack: '' })).toBe('Error');
    expect(buildCrashJson({ message: '', stack: '' }).exception.name).toBe('Error');
    const unnamed = new RangeError('');
    unnamed.name = '';
    unnamed.stack = '';
    const crash = buildCrashJson(unnamed);
    expect(crash.exception.name).toBe('RangeError');
    expect(crash.exception.frames.map((f) => f.trace)).toEqual(['at RangeError (<unknown>)']);
    expect(buildCrashJson(nameless('')).exception.name).toBe('Exception 0xc1f30001');
  });

  it('never throws on a hostile value', () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expect(errorSummary(revoked.proxy)).toBe('Error');
    expect(errorName(revoked.proxy)).toBe('Error');
  });
});

describe('toCrashFrame — a grouping-stable trace location', () => {
  const crashFrame = (file: string) =>
    buildCrashJson(errorWith('Error', 'boom', 'Error: boom\n    at x (a.js:1:1)'), {
      parseStack: () => [{ file, line: 3, column: 5, function: 'f', debugId: 'd' }],
    }).exception.frames[0];

  it('a secret in a webpack:// / file:// query ships in NEITHER data.source nor the trace, and the grouping trace is unchanged (#650)', () => {
    const withSecret = buildCrashJson(
      errorWith('Error', 'boom', 'Error: boom\n    at f (webpack://app/./src/x.js?token=abc:3:5)'),
    ).exception.frames[0];
    const plain = buildCrashJson(
      errorWith('Error', 'boom', 'Error: boom\n    at f (webpack://app/./src/x.js:3:5)'),
    ).exception.frames[0];
    expect(JSON.stringify(withSecret)).not.toContain('abc');
    expect(withSecret?.trace).toBe(plain?.trace);
    const viaFile = buildCrashJson(
      errorWith('Error', 'boom', 'Error: boom\n    at f (file:///app/x.mjs?token=abc:3:5)'),
    ).exception.frames[0];
    expect(JSON.stringify(viaFile)).not.toContain('abc');
    expect(viaFile?.trace).toBe('at f (/app/x.mjs:3:5)');
  });

  it('drops a URL query and fragment from the trace; data.source keeps the full file (debug-id join, display)', () => {
    const frame = crashFrame('https://shop.test/checkout?session=a1b2#/cart/42');
    expect(frame?.trace).toBe('at f (https://shop.test/checkout:3:5)');
    expect(frame?.data?.source).toBe('https://shop.test/checkout?session=a1b2#/cart/42');
    expect(frame?.debug_id).toBe('d');
  });

  it('two page loads that differ only by query, fragment or blob UUID give the SAME trace', () => {
    const pairs: Array<[string, string]> = [
      ['https://a.test/p?x=1', 'https://a.test/p?x=2'],
      ['https://a.test/p#one', 'https://a.test/p#two'],
      ['https://a.test/app.js?v=1#h', 'https://a.test/app.js'],
      [
        'blob:https://a.test/8f3c2b6e-1d4a-4c1e-9b0a-2f6d7e8c9a01',
        'blob:https://a.test/0a1b2c3d-4e5f-6789-abcd-ef0123456789',
      ],
      [
        'blob:null/8f3c2b6e-1d4a-4c1e-9b0a-2f6d7e8c9a01',
        'blob:null/11111111-2222-3333-4444-555555555555',
      ],
    ];
    for (const [a, b] of pairs) expect(crashFrame(a)?.trace).toBe(crashFrame(b)?.trace);
  });

  it('collapses a blob URL to its origin', () => {
    expect(crashFrame('blob:https://a.test:8443/8f3c2b6e-1d4a-4c1e-9b0a-2f6d7e8c9a01')?.trace).toBe(
      'at f (blob:https://a.test:8443:3:5)',
    );
    expect(crashFrame('blob:null/8f3c2b6e-1d4a-4c1e-9b0a-2f6d7e8c9a01')?.trace).toBe(
      'at f (blob:null:3:5)',
    );
    expect(
      crashFrame('blob:https://a.test/8f3c2b6e-1d4a-4c1e-9b0a-2f6d7e8c9a01 line 4 > eval')?.trace,
    ).toBe('at f (blob:https://a.test line 4 > eval:3:5)');
  });

  it('collapses a per-INSTALL extension UUID (Firefox, Safari) to a stable host; the path and data.source stay', () => {
    const firefox = 'moz-extension://3f1c9a2e-7b4d-4e8a-9c1f-0a2b3c4d5e6f/content/inject.js';
    expect(crashFrame(firefox)?.trace).toBe(
      'at f (moz-extension://extension/content/inject.js:3:5)',
    );
    expect(crashFrame(firefox)?.data?.source).toBe(firefox);
    expect(crashFrame('moz-extension://aaaa-bbbb/content/inject.js')?.trace).toBe(
      crashFrame(firefox)?.trace,
    ); // two users of the same extension: one location
    expect(
      crashFrame('safari-web-extension://8E2B1C3D-AAAA-4BBB-8CCC-1234567890AB/s.js?x=1')?.trace,
    ).toBe('at f (safari-web-extension://extension/s.js:3:5)');
    expect(crashFrame('MOZ-EXTENSION://ABC/a.js')?.trace).toBe(
      'at f (moz-extension://extension/a.js:3:5)',
    );
    // A Chrome extension id is the same for every install, and it names WHICH extension: kept.
    expect(crashFrame('chrome-extension://abcdefghijklmnopabcdefghijklmnop/a.js')?.trace).toBe(
      'at f (chrome-extension://abcdefghijklmnopabcdefghijklmnop/a.js:3:5)',
    );
    expect(stableFrameFile('moz-extension://uuid-1')).toBe('moz-extension://extension');
    // Only a file that IS an extension URL: one that merely mentions it later is left to the other rules.
    expect(stableFrameFile('https://a.test/p.js?from=moz-extension://u/y')).toBe(
      'https://a.test/p.js',
    );
  });

  it('a PLAIN path (no scheme) loses a query or fragment that follows its file extension; data.source keeps it', () => {
    expect(crashFrame('/srv/app/dist/main.js?v=3')?.trace).toBe('at f (/srv/app/dist/main.js:3:5)');
    expect(crashFrame('./src/x.mjs#L12')?.trace).toBe('at f (./src/x.mjs:3:5)');
    expect(crashFrame('app.js?t=1700000000000#top')?.trace).toBe('at f (app.js:3:5)');
    expect(crashFrame('C:\\app\\main.js?x=1')?.trace).toBe('at f (C:\\app\\main.js:3:5)');
    expect(crashFrame('/a/app.js?v=1 line 2 > eval')?.trace).toBe(
      'at f (/a/app.js line 2 > eval:3:5)',
    );
    // two builds that differ only by a cache-buster: one location
    expect(crashFrame('/srv/main.js?v=1')?.trace).toBe(crashFrame('/srv/main.js?v=2')?.trace);
    expect(crashFrame('/srv/app/dist/main.js?v=3')?.data?.source).toBe('/srv/app/dist/main.js?v=3');
    // only right AFTER an extension (a letter first): a `?` or `#` inside a name, or after a version number, stays
    expect(stableFrameFile('node_modules/q/a?b.js')).toBe('node_modules/q/a?b.js');
    // the FIRST `?` or `#` decides: a name that holds one is left whole, whatever follows; and only the first token is the file
    expect(stableFrameFile('node_modules/q/a?b.js?v=1')).toBe('node_modules/q/a?b.js?v=1');
    expect(stableFrameFile('node_modules/q/a?b.js#x')).toBe('node_modules/q/a?b.js#x');
    expect(stableFrameFile('/a/app line 2 > b.js?v=1')).toBe('/a/app line 2 > b.js?v=1');
    expect(stableFrameFile('/home/c#/proj/a.js')).toBe('/home/c#/proj/a.js');
    expect(stableFrameFile('/srv/v1.2#x/a.js')).toBe('/srv/v1.2#x/a.js');
    expect(stableFrameFile('/srv/main.js')).toBe('/srv/main.js');
  });

  // A `?` or `#` can be part of a DIRECTORY name (`My.App#2`, `proj.v2#x`, F#): cutting there merged every file under the folder into one
  // location. The query or fragment is cut only when it is the END of the file: nothing after it holds a `/` or `\`.
  it.each([
    // round 9's 21 paths (r9/s2.mts)
    ['C:\\x\\a.js?x', 'C:\\x\\a.js'],
    ['/srv/main.js?v=3', '/srv/main.js'],
    ['x.mjs#L12', 'x.mjs'],
    ['a.b?c=d.e', 'a.b'],
    ['/a?b/c.js?x', '/a?b/c.js?x'],
    ['/home/u/proj.v2#x/a.js', '/home/u/proj.v2#x/a.js'],
    ['/opt/lang.F#/src/a.js', '/opt/lang.F#/src/a.js'],
    ['/Users/me/My.App#2/index.js', '/Users/me/My.App#2/index.js'],
    ['webpack:///./src/a.js?abcd', 'webpack:///./src/a.js'],
    ['file:///a.mjs?v=1#x', 'file:///a.mjs'],
    ['data:text/javascript,foo.js?x', 'data:text/javascript,foo.js'],
    ['blob:http://x/uuid', 'blob:http://x'],
    ['/x/a.js', '/x/a.js'],
    ['node:internal/a', 'node:internal/a'],
    ['/x/node_modules/.vite/deps/react.js?v=abc123', '/x/node_modules/.vite/deps/react.js'],
    ['/x/a.test.ts?vitest=1', '/x/a.test.ts'],
    ['evalmachine.<anonymous>', 'evalmachine.<anonymous>'],
    ['/x/.next/server/chunks/123.js', '/x/.next/server/chunks/123.js'],
    ['/srv/app.bundle.min.js?h=1', '/srv/app.bundle.min.js'],
    ['/x/file.js#', '/x/file.js'],
    ['C:\\Program Files\\C#.Tools\\a.js', 'C:\\Program Files\\C#.Tools\\a.js'],
    // an "extension" starts with a letter: after a version number the `?` / `#` is part of the name
    ['/srv/build-1.2?x', '/srv/build-1.2?x'],
    ['/srv/v1.2#x', '/srv/v1.2#x'],
    // Windows: a `#` in a directory (backslash after it) stays, a query at the end goes
    ['C:\\proj.v2#x\\a.js', 'C:\\proj.v2#x\\a.js'],
    ['C:\\Users\\me\\My.App#2\\index.js', 'C:\\Users\\me\\My.App#2\\index.js'],
    ['D:\\app\\dist\\main.js#L1', 'D:\\app\\dist\\main.js'],
    // vite and webpack cache-busters
    ['/src/main.ts?v=8f3a2c1d', '/src/main.ts'],
    [
      '/@fs/x/node_modules/.vite/deps/chunk-ABC.js?v=1a2b',
      '/@fs/x/node_modules/.vite/deps/chunk-ABC.js',
    ],
    ['/dist/app.js?8f3a2c4d5e', '/dist/app.js'],
    ['./src/a.js?t=1700000000000', './src/a.js'],
    // a query that itself holds a path separator is left whole on a plain path (a URL's is still cut)
    ['/srv/a.js?from=a/b', '/srv/a.js?from=a/b'],
    ['https://a.test/a.js?from=a/b', 'https://a.test/a.js'],
    // file:// URLs
    ['file:///Users/me/My.App#2/index.js', 'file:///Users/me/My.App'],
    ['file:///C:/app/main.js?x=1', 'file:///C:/app/main.js'],
    // Firefox's ` line N > eval` suffix: only the file before it is touched
    ['/a/app.js?v=1 line 2 > eval', '/a/app.js line 2 > eval'],
    ['/a/My.App#2/x.js line 2 > eval', '/a/My.App#2/x.js line 2 > eval'],
    ['/a/app.js#h line 3 > Function', '/a/app.js line 3 > Function'],
  ])('stableFrameFile(%j) is %j', (file, stable) => {
    expect(stableFrameFile(file)).toBe(stable);
  });

  it('keeps what distinguishes code: the path, a Firefox eval suffix, a non-URL file, digits in a path', () => {
    expect(crashFrame('https://a.test/v2/app.123abc.js')?.trace).toBe(
      'at f (https://a.test/v2/app.123abc.js:3:5)',
    );
    expect(crashFrame('https://a.test/app.js?v=1 line 2 > eval')?.trace).toBe(
      'at f (https://a.test/app.js line 2 > eval:3:5)',
    );
    expect(crashFrame('./src/x.js')?.trace).toBe('at f (./src/x.js:3:5)');
    expect(crashFrame('node_modules/q/a?b.js')?.trace).toBe('at f (node_modules/q/a?b.js:3:5)');
    expect(crashFrame('webpack-internal:///./src/a.js?1234')?.trace).toBe(
      'at f (webpack-internal:///./src/a.js:3:5)',
    );
  });

  it('a frame with no line keeps its stable file alone', () => {
    const [frame] = buildCrashJson(errorWith('Error', 'boom', 'Error: boom\n    at x (a.js:1:1)'), {
      parseStack: () => [{ file: 'https://a.test/p?x=1', function: 'import()' }],
    }).exception.frames;
    expect(frame?.trace).toBe('at import() (https://a.test/p)');
  });
});

describe('buildCrashJson with a hostile non-Error value', () => {
  it('keeps the class name when the name getter throws', () => {
    class Widget {
      get name(): string {
        throw new Error('name getter');
      }
    }
    expect(buildCrashJson(new Widget()).exception.name).toBe('Widget');
  });

  it("does not throw when the value's message getter throws", () => {
    const hostile = {
      get message(): string {
        throw new Error('boom');
      },
    };
    const crash = buildCrashJson(hostile);
    expect(crash.exception.name).toBe('Object');
    expect(crash.exception.reason).toBe('[object Object]');
  });

  it('still produces an exception when the type name cannot be read', () => {
    const throwingName = {
      get name(): string {
        throw new Error('boom');
      },
    };
    const crash = buildCrashJson(throwingName);
    expect(crash.exception.name).toBe('Object');
  });
});

describe('describeThrown', () => {
  it('titles built-ins by what they are, not by their JSON: a RegExp by its source, a collection or byte buffer by its class alone', () => {
    expect(describeThrown(/foo/i)).toBe('RegExp: /foo/i');
    expect(describeThrown(new Date(Number.NaN))).toBe('Date: Invalid Date');
    expect(describeThrown(new Set([1, 2, 3]))).toBe('Set');
    expect(describeThrown(new Map([[1, 2]]))).toBe('Map');
    expect(describeThrown(new Uint8Array([69, 78, 79]))).toBe('Uint8Array');
    expect(describeThrown(new ArrayBuffer(8))).toBe('ArrayBuffer');
  });

  it('never throws for a revoked proxy or a hostile toStringTag', () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expect(() => describeThrown(revoked.proxy)).not.toThrow();
    const hostile = {
      get message(): string {
        throw new Error('boom');
      },
      get [Symbol.toStringTag](): string {
        throw new Error('boom');
      },
    };
    expect(() => describeThrown(hostile)).not.toThrow();
    expect(describeThrown(hostile)).toBe('Object: [object Object]');
  });

  it('keeps a string, number, boolean, null, undefined, symbol and bigint as their plain text', () => {
    expect(describeThrown('just a string')).toBe('just a string');
    expect(describeThrown(42)).toBe('42');
    expect(describeThrown(false)).toBe('false');
    expect(describeThrown(null)).toBe('null');
    expect(describeThrown(undefined)).toBe('undefined');
    expect(describeThrown(Symbol('s'))).toBe('Symbol(s)');
    expect(describeThrown(10n)).toBe('10');
  });

  it('describes a plain object by its class and a JSON preview, never "[object Object]"', () => {
    expect(describeThrown({ code: 42 })).toBe('Object: {"code":42}');
  });

  it("prefers an object's own message over its JSON", () => {
    expect(describeThrown({ name: 'HttpError', message: 'not found', status: 404 })).toBe(
      'HttpError: not found',
    );
  });

  it('names a class instance by its constructor', () => {
    class Quota {
      left = 0;
    }
    expect(describeThrown(new Quota())).toBe('Quota: {"left":0}');
  });

  it('survives a circular object and a throwing getter', () => {
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(describeThrown(loop)).toBe('Object: [object Object]');
    const bad = {
      get message(): string {
        throw new Error('getter');
      },
    };
    expect(describeThrown(bad)).toBe('Object: [object Object]');
  });

  it('keeps the 256-character limit when the engine tag itself is long (a hostile toStringTag)', () => {
    const hostile = {
      get message(): string {
        throw new Error('boom');
      },
      [Symbol.toStringTag]: 'x'.repeat(1000),
    };
    expect(describeThrown(hostile).length).toBeLessThanOrEqual(256);
    // the OUTER catch: a function whose name getter throws, with a long tag
    const fn = (): void => undefined;
    Object.defineProperty(fn, 'name', {
      get(): never {
        throw new Error('name getter');
      },
    });
    Object.defineProperty(fn, Symbol.toStringTag, { value: 'y'.repeat(1000) });
    expect(describeThrown(fn).length).toBeLessThanOrEqual(256);
  });

  it('survives a function whose name getter throws', () => {
    const fn = (): void => undefined;
    Object.defineProperty(fn, 'name', {
      get(): never {
        throw new Error('name getter');
      },
    });
    expect(describeThrown(fn)).toBe('[object Function]');
  });

  it('does not print the source of a function', () => {
    function secretNamedThing(): string {
      return 'api-key-123';
    }
    expect(describeThrown(secretNamedThing)).toBe('Function: secretNamedThing');
    expect(describeThrown(() => 1)).toBe('Function');
  });

  it('truncates a long value to 256 characters with an ellipsis', () => {
    const out = describeThrown({ blob: 'x'.repeat(1000) });
    expect(out).toHaveLength(256);
    expect(out.endsWith('…')).toBe(true);
    expect(describeThrown('y'.repeat(1000))).toHaveLength(256);
    expect(describeThrown('z'.repeat(256))).toBe('z'.repeat(256)); // exactly the limit is not clipped
    expect(describeThrown('z'.repeat(257))).toBe(`${'z'.repeat(255)}…`);
  });
});

describe('buildCrashJson — hostile and degenerate values (batch 0)', () => {
  // A non-string `stack` used to throw out of buildCrashJson (`parseStack(error.stack)` calls `.split`), losing the report; the node
  // listeners rethrew it, which is fatal in a real process.
  describe('a non-string stack', () => {
    it.each([
      ['an object', {}],
      ['a number', 42],
      ['null', null],
      ['a function', () => 1],
    ])('ships the Error with no frames instead of throwing (%s)', (_label, stack) => {
      const err = new Error('boom');
      (err as { stack?: unknown }).stack = stack;
      const crash = buildCrashJson(err, { parseStack: parseV8Stack });
      expect(crash.exception.name).toBe('Error');
      expect(crash.exception.reason).toBe('boom');
    });

    it('survives a stack getter that throws', () => {
      const err = new Error('boom');
      Object.defineProperty(err, 'stack', {
        get() {
          throw new Error('hostile');
        },
      });
      expect(buildCrashJson(err).exception.reason).toBe('boom');
    });

    it('survives name and message getters that throw', () => {
      const err = new Error('x');
      for (const key of ['name', 'message']) {
        Object.defineProperty(err, key, {
          get() {
            throw new Error('hostile');
          },
        });
      }
      const crash = buildCrashJson(err);
      expect(crash.exception.name).toBe('Error');
      expect(crash.exception.reason).toBeUndefined();
    });

    it('survives non-string name and message', () => {
      const err = new Error('x');
      (err as { name: unknown }).name = { not: 'a string' };
      (err as { message: unknown }).message = { not: 'a string' };
      const crash = buildCrashJson(err);
      expect(crash.exception.name).toBe('Error');
      expect(crash.exception.reason).toBeUndefined();
    });
  });

  describe('the reason of a non-Error', () => {
    // Round 16: the JSON rendering of a thrown object walks at most REASON_JSON_LIMITS (4096 nodes, 64 KiB of characters), far less
    // than the general 25,000 / 16 MiB: the reason keeps 1024 characters anyway. Pinned in reads of the thrown object.
    const countingKeys = (entries: number, value: (i: number) => unknown) => {
      const state = { reads: 0 };
      const target = Object.fromEntries(
        Array.from({ length: entries }, (_, i) => [`k${i}`, value(i)]),
      );
      const thrown = new Proxy(target, {
        get(t, key, receiver) {
          if (typeof key === 'string' && key.startsWith('k')) state.reads += 1;
          return Reflect.get(t, key, receiver);
        },
      });
      return { thrown, state };
    };

    it('walks at most 4096 nodes of a thrown object (its JSON rendering is cut there, marked)', () => {
      const { thrown, state } = countingKeys(10_000, (i) => i);
      const reason = buildCrashJson(thrown).exception.reason as string;
      // Two walks of the budget: the strict copy throws past it, the lenient one renders the part that fits (marked cut).
      expect(state.reads).toBeGreaterThan(4_000); // it did render
      expect(state.reads).toBeLessThanOrEqual(2 * 4096);
      expect(reason.startsWith('{"k0":0,"k1":1')).toBe(true);
      expect(reason.endsWith('…')).toBe(true);
    });

    it("reads at most 64 KiB of a thrown object's strings", () => {
      // 1 KiB values: the 64 KiB budget is spent after about 63 of them (the keys count too).
      const { thrown, state } = countingKeys(200, () => 'x'.repeat(1024));
      buildCrashJson(thrown);
      expect(state.reads).toBeGreaterThan(50);
      expect(state.reads).toBeLessThanOrEqual(2 * 64); // the strict walk and the lenient one
    });

    it('is bounded', () => {
      const crash = buildCrashJson({ blob: 'x'.repeat(50_000) });
      expect(crash.exception.reason?.length).toBeLessThanOrEqual(1024);
      expect(crash.exception.reason?.endsWith('…')).toBe(true);
    });

    it('never ships a thrown function’s source text', () => {
      const secret = () => 'application source that must not leave the page';
      const crash = buildCrashJson(secret);
      expect(JSON.stringify(crash)).not.toContain('application source');
      expect(crash.exception.name).toBe('Function');
    });

    it('treats a whitespace-only reason as empty', () => {
      expect(buildCrashJson('   ').exception.reason).toBeUndefined();
    });
  });

  describe('the marker frame of an unlocated primitive (#626: the issue title must say what it is)', () => {
    // The worker titles an issue "<name> at <top frame location>" and groups on the same pair, so the marker must read as prose.
    it.each([
      [null, 'Null', '<thrown null>'],
      [undefined, 'Undefined', '<thrown undefined>'],
      [false, 'Boolean', '<thrown false>'],
      [0, 'Number', '<thrown 0>'],
      [-0.5, 'Number', '<thrown -0.5>'],
      ['', 'String', '<thrown an empty string>'],
      ['  \n ', 'String', '<thrown an empty string>'],
      [10n, 'Bigint', '<thrown 10>'],
      [Symbol('why'), 'Symbol', '<thrown Symbol(why)>'],
    ])('%s is located as an unlocated marker, not as a file-less "<unknown>"', (value, name, marker) => {
      const { exception } = buildCrashJson(value);
      expect(exception.name).toBe(name);
      expect(exception.frames).toHaveLength(1);
      expect(exception.frames[0]?.trace).toBe(`at ${marker} (<unlocated>)`);
      expect(exception.frames[0]?.data).toEqual({ member: marker, source: '<unlocated>' });
      expect(exception.frames[0]?.user).toBe(true);
    });

    it('clips a long primitive marker to the 256-character marker cap', () => {
      const fn = buildCrashJson(10n ** 400n).exception.frames[0]?.data?.member as string;
      expect(fn).toHaveLength(256);
      expect(fn.startsWith('<thrown 1000')).toBe(true);
      expect(fn.endsWith('\u2026')).toBe(true);
    });

    it('groups per reason: equal values share a trace, different ones do not', () => {
      const trace = (v: unknown) => buildCrashJson(v).exception.frames[0]?.trace;
      expect(trace(null)).toBe(trace(null));
      expect(trace(null)).not.toBe(trace(undefined));
      expect(trace(0)).not.toBe(trace(false));
      expect(trace(0)).not.toBe(trace(1));
    });

    it('a non-empty string keeps its text as the marker (the message is what identifies it)', () => {
      const frame = buildCrashJson('boom').exception.frames[0];
      expect(frame?.trace).toBe('at boom (<unknown>)');
    });

    it('a located primitive (caller frames) is unchanged', () => {
      const frames = buildCrashJson(null, {
        syntheticFrames: [{ file: 'app.js', line: 1, column: 2, function: 'f' }],
      }).exception.frames;
      expect(frames.map((f) => f.trace)).toEqual(['at f (app.js:1:2)']);
    });

    it('with markerLeads the marker still leads and the caller frames follow as context', () => {
      const frames = buildCrashJson(undefined, {
        markerLeads: true,
        syntheticFrames: [{ file: 'fw.js', line: 1, column: 2, function: 'hook' }],
      }).exception.frames;
      expect(frames.map((f) => f.trace)).toEqual([
        'at <thrown undefined> (<unlocated>)',
        'at hook (fw.js:1:2)',
      ]);
    });
  });

  describe('the marker frame when there is nothing to name it by', () => {
    it.each([
      ['an empty string', ''],
      ['whitespace', '  \n '],
    ])('exists for %s, so the report still has a grouping location', (_l, value) => {
      const frames = buildCrashJson(value).exception.frames;
      expect(frames).toHaveLength(1);
      expect(frames[0]?.data?.member).toBe('<thrown an empty string>');
    });

    it('an opaque object is named by its class, not a primitive marker (stable, never its contents)', () => {
      const frames = buildCrashJson(new Map([['secret', 1]])).exception.frames;
      expect(frames.map((f) => f.data?.member)).toEqual(['Map']);
    });

    it('keeps different numbers in different markers (404 is not 500)', () => {
      const a = buildCrashJson('HTTP 404').exception.frames[0]?.data?.member;
      const b = buildCrashJson('HTTP 500').exception.frames[0]?.data?.member;
      expect(a).toBe('HTTP 404');
      expect(b).toBe('HTTP 500');
    });
  });

  describe('an Error that has no frames of its own', () => {
    it.each([
      ['no stack', undefined],
      ['a header-only stack', 'Error: boom'],
      ['an empty stack', ''],
    ])('gets a marker frame named by its message (%s)', (_l, stack) => {
      const crash = buildCrashJson(errorWith('Error', 'boom', stack), { parseStack: parseV8Stack });
      expect(crash.exception.frames.map((f) => f.data?.member)).toEqual(['boom']);
    });

    it('falls back to the name when there is no message', () => {
      const crash = buildCrashJson(errorWith('TimeoutError', '', undefined));
      expect(crash.exception.frames.map((f) => f.data?.member)).toEqual(['TimeoutError']);
    });

    it('names the marker by the error when its message is only whitespace', () => {
      const crash = buildCrashJson(errorWith('TimeoutError', '  ', undefined));
      expect(crash.exception.frames.map((f) => f.data?.member)).toEqual(['TimeoutError']);
    });

    it('does not mark an Error that has real frames', () => {
      const err = errorWith('Error', 'boom', 'Error: boom\n    at f (/app/a.js:1:2)');
      const crash = buildCrashJson(err, { parseStack: parseV8Stack });
      expect(crash.exception.frames.map((f) => f.data?.member)).toEqual(['f']);
    });

    it('marks a frameless cause too: the worker takes the top location ONLY from the innermost signed link', () => {
      // common._construct_signature sets top_location only on the link with no cause; a frameless innermost cause left the WHOLE
      // report without a signature. The reason is already signed per link, so a marker named by it adds no new split.
      const outer = errorWith('Error', 'outer', 'Error: outer\n    at f (/app/a.js:1:2)');
      (outer as { cause?: unknown }).cause = errorWith('Error', 'inner', undefined);
      const crash = buildCrashJson(outer, { parseStack: parseV8Stack });
      expect(crash.exception.cause?.frames.map((f) => f.data?.member)).toEqual(['inner']);
      expect(crash.exception.cause?.frames[0]?.trace).not.toBe('');
      expect(crash.exception.cause?.display_only).toBeUndefined();
      expect(crash.exception.frames[0]?.trace).toContain('at f ');
    });

    it('names a frameless, messageless cause by its name', () => {
      const outer = errorWith('Error', 'outer', 'Error: outer\n    at f (/app/a.js:1:2)');
      (outer as { cause?: unknown }).cause = errorWith('RangeError', '', 'RangeError');
      const crash = buildCrashJson(outer, { parseStack: parseV8Stack });
      expect(crash.exception.cause?.frames.map((f) => f.data?.member)).toEqual(['RangeError']);
    });

    it('keeps a cause with real frames unmarked', () => {
      const outer = errorWith('Error', 'outer', 'Error: outer\n    at f (/app/a.js:1:2)');
      (outer as { cause?: unknown }).cause = errorWith(
        'Error',
        'inner',
        'Error: inner\n    at g (/app/b.js:3:4)',
      );
      const crash = buildCrashJson(outer, { parseStack: parseV8Stack });
      expect(crash.exception.cause?.frames.map((f) => f.data?.member)).toEqual(['g']);
    });
  });
});

describe('every signed link is locatable (property)', () => {
  // The worker signs each link that is not display_only and takes the location from the innermost one: a signed link with no frame is
  // a report with no signature. Deterministic pseudo-random nestings (depth 0-10) of every link shape.
  type Shape = (inner: unknown) => unknown;
  const located = 'Error: x\n    at here (/app/a.js:1:2)';
  const shapes: readonly Shape[] = [
    (inner) => Object.assign(errorWith('Error', 'with frames', located), { cause: inner }),
    (inner) => Object.assign(errorWith('TypeError', 'no frames', undefined), { cause: inner }),
    (inner) => Object.assign(errorWith('Error', '', ''), { cause: inner }),
    (inner) =>
      Object.assign(
        errorWith('Error', 'unparseable', 'React component stack:\n    in Foo\n    in Bar'),
        { cause: inner },
      ),
    () => 'a string cause',
    () => ({ code: 7 }),
    () => null,
    () => runInNewContext('new Error("cross realm")'),
    (inner) => {
      const e = new Error('getter-throwing');
      Object.defineProperty(e, 'stack', {
        get() {
          throw new Error('no');
        },
      });
      (e as { cause?: unknown }).cause = inner;
      return e;
    },
    (inner) => {
      const e = new Error('throwing name');
      Object.defineProperty(e, 'name', {
        get() {
          throw new Error('no');
        },
      });
      (e as { cause?: unknown }).cause = inner;
      return e;
    },
  ];
  let seed = 12345;
  const next = (n: number): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const cases = Array.from({ length: 300 }, (_, i) => {
    const depth = i % 11;
    let value: unknown = (shapes[next(shapes.length)] as Shape)(undefined);
    for (let d = 0; d < depth; d++)
      value = (shapes[next(4) === 0 ? 4 + next(shapes.length - 4) : next(4)] as Shape)(value);
    return value;
  });

  it('gives every non-display_only link at least one frame with a non-empty trace', () => {
    let links = 0;
    for (const value of cases) {
      const crash = buildCrashJson(value, { parseStack: parseV8Stack });
      for (
        let link: typeof crash.exception | undefined = crash.exception;
        link !== undefined;
        link = link.cause
      ) {
        if (link.display_only === true) continue;
        links++;
        expect(link.frames.length).toBeGreaterThan(0);
        expect(link.frames.every((f) => typeof f.trace === 'string' && f.trace.trim() !== '')).toBe(
          true,
        );
      }
    }
    expect(links).toBeGreaterThan(300); // the nestings really produced signed causes, not only top levels
  });
});

describe('buildCrashJson — error recognition and chains (batch 1)', () => {
  const foreign = (message: string, stack?: string): Error => {
    const e = runInNewContext(`new TypeError(${JSON.stringify(message)})`) as Error;
    if (stack !== undefined) e.stack = stack;
    return e;
  };

  describe('an Error from another realm', () => {
    it('is parsed like an Error: its own name, message and frames survive', () => {
      const e = foreign('boom', 'TypeError: boom\n    at widget (https://cdn.test/w.js:3:9)');
      expect(e instanceof Error).toBe(false); // the premise: instanceof cannot tell
      const crash = buildCrashJson(e, { parseStack: parseV8Stack });
      expect(crash.exception.name).toBe('TypeError');
      expect(crash.exception.reason).toBe('boom');
      expect(crash.exception.frames.map((f) => f.data?.member)).toEqual(['widget']);
    });

    it('with no stack still gets the message-named marker', () => {
      const crash = buildCrashJson(foreign('boom'), { parseStack: parseV8Stack });
      expect(crash.exception.name).toBe('TypeError');
      expect(crash.exception.frames.length).toBeGreaterThan(0);
    });

    it('is followed as a cause too', () => {
      const outer = new Error('outer');
      outer.stack = 'Error: outer\n    at f (/app/a.js:1:2)';
      (outer as { cause?: unknown }).cause = foreign(
        'inner',
        'TypeError: inner\n    at g (/app/b.js:4:5)',
      );
      const crash = buildCrashJson(outer, { parseStack: parseV8Stack });
      expect(crash.exception.cause?.name).toBe('TypeError');
      expect(crash.exception.cause?.frames.map((f) => f.data?.member)).toEqual(['g']);
    });
  });

  describe('a display-only context (attachDisplayOnlyContext): shown, never a signature input', () => {
    const signatureOf = (error: Error) =>
      detectedReportSignature(
        createReportingRequest({
          source: { type: 'crash', mechanism: 'uncaught' },
          crash: buildCrashJson(error, { parseStack: parseV8Stack }) as CrashJson,
        }),
      );

    it('is shipped as a display_only link (its frames and reason shown), and the signature is the same as without it', () => {
      const plain = errorWith('Error', 'boom', 'Error: boom\n    at render (/app/App.js:3:4)');
      const linked = errorWith('Error', 'boom', 'Error: boom\n    at render (/app/App.js:3:4)');
      const context = errorWith(
        'Error',
        'context v1',
        'context\n    at Widget (https://a.test/x-1.js?v=1:1:2)',
      );
      attachDisplayOnlyContext(linked, context);
      const crash = buildCrashJson(linked, { parseStack: parseV8Stack }) as CrashJson;
      expect(crash.exception.cause?.display_only).toBe(true);
      expect(crash.exception.cause?.reason).toBe('context v1');
      expect(crash.exception.cause?.frames[0]?.trace).toContain('Widget');
      expect(signatureOf(linked)).toBe(signatureOf(plain));
    });

    it('an Error REPORTED itself is never display-only, though it is the context of another', () => {
      const own = errorWith('Error', 'own', 'Error: own\n    at f (/a.js:1:1)');
      attachDisplayOnlyContext(
        errorWith('Error', 'other', 'Error: other\n    at g (/a.js:2:2)'),
        own,
      );
      expect(
        (buildCrashJson(own, { parseStack: parseV8Stack }) as CrashJson).exception.display_only,
      ).toBeUndefined();
    });

    it('an unmarked Error link stays signed', () => {
      const outer = errorWith('Error', 'outer', 'Error: outer\n    at f (/a.js:1:1)');
      outer.cause = errorWith('Error', 'inner', 'Error: inner\n    at g (/a.js:2:2)');
      expect(
        (buildCrashJson(outer, { parseStack: parseV8Stack }) as CrashJson).exception.cause
          ?.display_only,
      ).toBeUndefined();
    });
  });

  describe('attachDisplayOnlyContext: context an adapter attaches to a REPORTED error, never written into the error or its causes', () => {
    const build = (error: unknown): CrashJson =>
      buildCrashJson(error, { parseStack: parseV8Stack }) as CrashJson;
    const chain = (crash: CrashJson): Array<[string | undefined, boolean | undefined]> => {
      const links: Array<[string | undefined, boolean | undefined]> = [];
      for (
        let link: CrashJson['exception'] | undefined = crash.exception;
        link;
        link = link.cause
      ) {
        links.push([link.reason, link.display_only]);
      }
      return links;
    };
    const context = (text: string): Error =>
      errorWith('Error', text, `${text}\n    at Widget (https://a.test/x-1.js?v=1:1:2)`);
    /** An error with `causes` Error causes below it (the last one has none). */
    const withCauses = (causes: number): Error => {
      const top = errorWith('Error', 'top', 'Error: top\n    at f (/a.js:1:1)');
      let link: Error = top;
      for (let i = 1; i <= causes; i++) {
        const next = errorWith('Error', `c${i}`, `Error: c${i}\n    at g (/a.js:${i}:1)`);
        link.cause = next;
        link = next;
      }
      return top;
    };

    it('ships as the LAST link, display_only, after the whole signed chain; nothing is written into the errors', () => {
      const shared = errorWith('Error', 'offline', 'Error: offline\n    at net (/a.js:9:9)');
      const reported = errorWith('Error', 'boom', 'Error: boom\n    at render (/a.js:3:4)');
      reported.cause = shared;
      expect(attachDisplayOnlyContext(reported, context('stack A'))).toBe(true);
      expect(chain(build(reported))).toEqual([
        ['boom', undefined],
        ['offline', undefined],
        ['stack A', true],
      ]);
      expect(reported.cause).toBe(shared);
      expect(Object.hasOwn(shared, 'cause')).toBe(false); // the application's shared cause is never written
    });

    it('two errors sharing one cause, reported from two components: each chain carries ONLY its own context', () => {
      const offline = errorWith('Error', 'offline', 'Error: offline\n    at net (/a.js:9:9)');
      const first = errorWith('Error', 'first', 'Error: first\n    at a (/a.js:1:1)');
      const second = errorWith('Error', 'second', 'Error: second\n    at b (/a.js:2:2)');
      first.cause = offline;
      second.cause = offline;
      attachDisplayOnlyContext(first, context('component A'));
      attachDisplayOnlyContext(second, context('component B'));
      expect(chain(build(first))).toEqual([
        ['first', undefined],
        ['offline', undefined],
        ['component A', true],
      ]);
      expect(chain(build(second))).toEqual([
        ['second', undefined],
        ['offline', undefined],
        ['component B', true],
      ]);
      expect(chain(build(offline))).toEqual([['offline', undefined]]); // reported itself later: nothing of either component
    });

    // An application REUSES error instances (`const offline = new Error('offline')`, rethrown on every failure). A component stack was
    // attached for the report a boundary was making; a later report through the same instance (window error, rejection) is unrelated.
    it('applies to the ONE report it was attached for: the first crash built takes it; the same instance reported again shows none', () => {
      const reused = withCauses(0);
      attachDisplayOnlyContext(reused, context('component A'));
      expect(chain(build(reused))).toEqual([
        ['top', undefined],
        ['component A', true],
      ]);
      expect(displayOnlyContextOf(reused)).toBeUndefined();
      expect(chain(build(reused))).toEqual([['top', undefined]]);
      attachDisplayOnlyContext(reused, context('component B')); // the next boundary report: its own context, once
      expect(chain(build(reused)).at(-1)).toEqual(['component B', true]);
      expect(chain(build(reused))).toEqual([['top', undefined]]);
    });

    it('an explicit displayContext (the report carries its own) is the one shown, null shows none, and neither touches the attached one', () => {
      const reported = withCauses(0);
      const attached = context('attached');
      attachDisplayOnlyContext(reported, attached);
      const own = (displayContext: Error | null): CrashJson =>
        buildCrashJson(reported, { parseStack: parseV8Stack, displayContext }) as CrashJson;
      expect(chain(own(context('its own')))).toEqual([
        ['top', undefined],
        ['its own', true],
      ]);
      expect(chain(own(null))).toEqual([['top', undefined]]);
      expect(displayOnlyContextOf(reported)).toBe(attached);
    });

    it('takeDisplayOnlyContext returns the attached context once and forgets it; nothing for any other value, never a throw', () => {
      const reported = withCauses(0);
      const ctx = context('ctx');
      attachDisplayOnlyContext(reported, ctx);
      expect(takeDisplayOnlyContext(reported)).toBe(ctx);
      expect(takeDisplayOnlyContext(reported)).toBeUndefined();
      expect(displayOnlyContextOf(reported)).toBeUndefined();
      for (const value of [undefined, null, 'a string', 1, Symbol('s'), {}, () => 1]) {
        expect(takeDisplayOnlyContext(value)).toBeUndefined();
      }
    });

    it('detachDisplayOnlyContext forgets the context only while it is still the one attached; never a throw', () => {
      const reported = withCauses(0);
      const mine = context('mine');
      const theirs = context('theirs');
      attachDisplayOnlyContext(reported, mine);
      attachDisplayOnlyContext(reported, theirs); // another caller attached its own meanwhile
      detachDisplayOnlyContext(reported, mine);
      expect(displayOnlyContextOf(reported)).toBe(theirs); // not mine to remove
      detachDisplayOnlyContext(reported, theirs);
      expect(displayOnlyContextOf(reported)).toBeUndefined();
      for (const value of [undefined, null, 'a string', 1, Symbol('s'), {}, () => 1]) {
        expect(() => detachDisplayOnlyContext(value, mine)).not.toThrow();
      }
    });

    it('attached again, the latest context replaces the earlier one', () => {
      const reported = withCauses(0);
      attachDisplayOnlyContext(reported, context('old'));
      attachDisplayOnlyContext(reported, context('new'));
      expect(chain(build(reported))).toEqual([
        ['top', undefined],
        ['new', true],
      ]);
    });

    it('fits only while the chain a report shows has room: 10 errors (9 causes) yes, 11 errors (10 causes) no', () => {
      const ten = withCauses(9);
      expect(attachDisplayOnlyContext(ten, context('stack'))).toBe(true);
      const shown = chain(build(ten));
      expect(shown).toHaveLength(11); // the top, its 9 causes, and the context as the 10th link: the deepest a report shows
      expect(shown.at(-1)).toEqual(['stack', true]);
      const eleven = withCauses(10);
      expect(attachDisplayOnlyContext(eleven, context('stack'))).toBe(false); // it would be an 11th link, never shown
      expect(chain(build(eleven))).toHaveLength(11);
      expect(chain(build(eleven)).at(-1)).toEqual(['c10', undefined]);
    });

    it("counts links as a report shows them: a blank cause is none, an object that is not an Error is the last; the context's own cause is beyond the last link", () => {
      const blankTail = withCauses(9);
      let tail = blankTail;
      while (tail.cause instanceof Error) tail = tail.cause;
      (tail as { cause?: unknown }).cause = '   ';
      expect(attachDisplayOnlyContext(blankTail, context('stack'))).toBe(true); // 9 links shown: room for the 10th
      const objectCause = errorWith('Error', 'top', 'Error: top\n    at f (/a.js:1:1)');
      (objectCause as { cause?: unknown }).cause = { message: 'plain', cause: withCauses(10) };
      expect(attachDisplayOnlyContext(objectCause, context('stack'))).toBe(true); // 1 link: the plain object, its cause unread
      const deepest = withCauses(9);
      const own = context('stack');
      own.cause = errorWith('Error', 'beyond', 'Error: beyond\n    at z (/a.js:8:8)');
      attachDisplayOnlyContext(deepest, own);
      const shown = chain(build(deepest));
      expect(shown).toHaveLength(11); // the context is the 10th link; its own cause would be an 11th, never shown
      expect(shown.at(-1)).toEqual(['stack', true]);
    });

    it('a chain that became too deep after attaching: the context is left out rather than cut a signed link', () => {
      const reported = withCauses(9);
      attachDisplayOnlyContext(reported, context('stack'));
      let tail = reported;
      while (tail.cause instanceof Error) tail = tail.cause;
      tail.cause = errorWith('Error', 'late', 'Error: late\n    at h (/a.js:5:5)');
      const shown = chain(build(reported));
      expect(shown).toHaveLength(11);
      expect(shown.at(-1)).toEqual(['late', undefined]);
    });

    it('a cyclic chain, or one that ends in a value that is not an Error: appended after the last link shown', () => {
      const a = errorWith('Error', 'a', 'Error: a\n    at f (/a.js:1:1)');
      const b = errorWith('Error', 'b', 'Error: b\n    at g (/a.js:2:2)');
      a.cause = b;
      b.cause = a;
      expect(attachDisplayOnlyContext(a, context('ctx'))).toBe(true);
      expect(chain(build(a))).toEqual([
        ['a', undefined],
        ['b', undefined],
        ['ctx', true],
      ]);
      const text = errorWith('Error', 'top', 'Error: top\n    at f (/a.js:1:1)');
      (text as { cause?: unknown }).cause = 'low-level failure';
      expect(attachDisplayOnlyContext(text, context('ctx'))).toBe(true);
      expect(chain(build(text))).toEqual([
        ['top', undefined],
        ['low-level failure', true],
        ['ctx', true],
      ]);
    });

    it('a frozen error takes it too (nothing is written into it); a non-Error or a hostile chain never throws', () => {
      const frozen = Object.freeze(withCauses(1));
      expect(attachDisplayOnlyContext(frozen, context('ctx'))).toBe(true);
      expect(chain(build(frozen)).at(-1)).toEqual(['ctx', true]);
      expect(attachDisplayOnlyContext('a string', context('ctx'))).toBe(false);
      expect(attachDisplayOnlyContext({ message: 'plain' }, context('ctx'))).toBe(false);
      const hostile = withCauses(0);
      Object.defineProperty(hostile, 'cause', {
        get(): never {
          throw new Error('hostile');
        },
      });
      expect(attachDisplayOnlyContext(hostile, context('ctx'))).toBe(true); // a cause that cannot be read is no link
      const trap = (): never => {
        throw new Error('trap');
      };
      const proxy = new Proxy(withCauses(0), {
        get: trap,
        getPrototypeOf: trap,
        has: trap,
        ownKeys: trap,
        getOwnPropertyDescriptor: trap,
      });
      expect(() => attachDisplayOnlyContext(proxy, context('ctx'))).not.toThrow();
      const shapedProxy = new Proxy(withCauses(0), {
        get: (target, key) => (key === 'cause' ? trap() : Reflect.get(target, key)),
      });
      expect(attachDisplayOnlyContext(shapedProxy, context('ctx'))).toBe(true);
    });

    it('a context that is already a link of the chain is not shown twice', () => {
      const reported = withCauses(1);
      const inChain = reported.cause as Error;
      attachDisplayOnlyContext(reported, inChain);
      expect(chain(build(reported))).toEqual([
        ['top', undefined],
        ['c1', undefined],
      ]);
    });

    it('a non-Error reported value never carries one', () => {
      expect(chain(build('a string'))).toHaveLength(1);
    });

    it('displayOnlyContextOf reads it back for the error it was attached to, and nothing for any other value', () => {
      const reported = withCauses(0);
      const ctx = context('ctx');
      attachDisplayOnlyContext(reported, ctx);
      expect(displayOnlyContextOf(reported)).toBe(ctx);
      expect(displayOnlyContextOf(withCauses(0))).toBeUndefined();
    });

    it('the context object itself is never marked: where it is an ordinary cause of another error, it stays signed', () => {
      const ctx = context('shared context');
      attachDisplayOnlyContext(withCauses(0), ctx);
      const other = errorWith('Error', 'other', 'Error: other\n    at k (/a.js:7:7)');
      other.cause = ctx;
      expect(chain(build(other))).toEqual([
        ['other', undefined],
        ['shared context', undefined],
      ]);
    });
  });

  describe('a cause that is not an Error', () => {
    const withCause = (cause: unknown): Error => {
      const e = errorWith('Error', 'outer', 'Error: outer\n    at f (/app/a.js:1:2)');
      (e as { cause?: unknown }).cause = cause;
      return e;
    };

    it('a string cause becomes a synthetic link rather than vanishing', () => {
      const crash = buildCrashJson(withCause('low-level failure'), { parseStack: parseV8Stack });
      expect(crash.exception.cause?.name).toBe('String');
      expect(crash.exception.cause?.display_only).toBe(true); // shown, but never part of the grouping signature
      expect(crash.exception.cause?.reason).toBe('low-level failure');
      expect(crash.exception.cause?.frames.map((f) => f.data?.member)).toEqual([
        'low-level failure',
      ]);
    });

    it('an object cause is described by class and message, NEVER by its JSON (it can hold credentials)', () => {
      const secret = { headers: { authorization: 'Bearer abc' }, url: 'https://u:p@h/?token=1' };
      const crash = buildCrashJson(withCause(secret), { parseStack: parseV8Stack });
      expect(crash.exception.cause?.name).toBe('Object');
      expect(crash.exception.cause?.reason).toBeUndefined();
      expect(JSON.stringify(crash)).not.toContain('Bearer abc');
      const withMessage = buildCrashJson(withCause({ message: 'pool exhausted', pw: 'x' }), {
        parseStack: parseV8Stack,
      });
      expect(withMessage.exception.cause?.reason).toBe('pool exhausted');
      expect(JSON.stringify(withMessage)).not.toContain('"pw"');
    });

    it('a blank string cause is no link; false and 0 are the app\u2019s own values and stay', () => {
      expect(
        buildCrashJson(withCause(''), { parseStack: parseV8Stack }).exception.cause,
      ).toBeUndefined();
      expect(
        buildCrashJson(withCause('  '), { parseStack: parseV8Stack }).exception.cause,
      ).toBeUndefined();
      expect(
        buildCrashJson(withCause(false), { parseStack: parseV8Stack }).exception.cause?.reason,
      ).toBe('false');
      expect(
        buildCrashJson(withCause(0), { parseStack: parseV8Stack }).exception.cause?.reason,
      ).toBe('0');
    });

    it('an Error cause is a real link: no display_only', () => {
      const inner = errorWith('Error', 'inner', 'Error: inner\n    at g (/app/b.js:1:1)');
      const crash = buildCrashJson(withCause(inner), { parseStack: parseV8Stack });
      expect('display_only' in (crash.exception.cause ?? {})).toBe(false);
    });

    it.each([
      ['undefined', undefined],
      ['null', null],
    ])('%s is no cause', (_l, cause) => {
      const { exception } = buildCrashJson(withCause(cause), { parseStack: parseV8Stack });
      expect(exception.cause).toBeUndefined();
      expect('cause' in exception).toBe(false);
    });

    it('a self-referencing object cause terminates', () => {
      const loop: Record<string, unknown> = {};
      loop.cause = loop;
      const crash = buildCrashJson(withCause(loop), { parseStack: parseV8Stack });
      expect(crash.exception.cause?.name).toBe('Object');
    });

    it('a throwing `cause` getter costs the link, not the report', () => {
      const e = errorWith('Error', 'outer', 'Error: outer\n    at f (/app/a.js:1:2)');
      Object.defineProperty(e, 'cause', {
        get() {
          throw new Error('hostile');
        },
      });
      const crash = buildCrashJson(e, { parseStack: parseV8Stack });
      expect(crash.exception.reason).toBe('outer');
      expect(crash.exception.cause).toBeUndefined();
    });

    it('the depth limit still holds for a chain of Errors ending in a primitive', () => {
      let chain: unknown = 'root';
      for (let i = 0; i < 20; i++) {
        const e = errorWith('Error', `e${i}`, `Error: e${i}\n    at f (/app/a.js:1:2)`);
        (e as { cause?: unknown }).cause = chain;
        chain = e;
      }
      let depth = 0;
      for (
        let c = buildCrashJson(chain, { parseStack: parseV8Stack }).exception.cause;
        c;
        c = c.cause
      )
        depth++;
      expect(depth).toBeGreaterThan(0);
      expect(depth).toBeLessThan(20);
    });

    it('hands the enricher the link\u2019s own depth', () => {
      const depths: number[] = [];
      buildCrashJson(withCause('low-level'), {
        parseStack: parseV8Stack,
        enrichFrames: (_e, frames, info) => {
          depths.push(info?.depth ?? -1);
          return frames;
        },
      });
      expect(depths).toEqual([0, 1]);
    });
  });

  // The worker walks only the `cause` chain for symbolication, yet folds `suppressed` members into the signature with their MINIFIED top
  // frame, so emitting it would change every AggregateError's grouping on each deploy. Members travel in the description instead.
  describe('AggregateError', () => {
    it('never emits `suppressed` (the worker would sign it with unsymbolicated frames)', () => {
      const agg = new AggregateError([new Error('a'), 'plain'], 'all failed');
      const crash = buildCrashJson(agg, { parseStack: parseV8Stack });
      expect('suppressed' in crash.exception).toBe(false);
    });

    it('does not follow an `errors` array on an ordinary Error (validation errors carry user input there)', () => {
      const validation = new Error('Validation failed');
      (validation as { errors?: unknown }).errors = [{ field: 'password', value: 'hunter2' }];
      const json = JSON.stringify(buildCrashJson(validation, { parseStack: parseV8Stack }));
      expect(json).not.toContain('hunter2');
    });
  });
});

// A high surrogate not followed by a low one, or a low one not preceded by a high one (`String#isWellFormed` is newer than the lib target).
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

describe('buildCrashJson — review fixes (round 1)', () => {
  describe('the clip', () => {
    it('leaves a 1024-char reason whole and clips 1025 to exactly 1024 ending in an ellipsis', () => {
      expect(buildCrashJson('x'.repeat(1024)).exception.reason).toBe('x'.repeat(1024));
      const clipped = buildCrashJson('x'.repeat(1025)).exception.reason ?? '';
      expect(clipped).toHaveLength(1024);
      expect(clipped).toBe(`${'x'.repeat(1023)}\u2026`);
    });

    it('never leaves half of a surrogate pair at the cut', () => {
      const reason = buildCrashJson(`${'x'.repeat(1022)}\u{1F600}\u{1F600}`).exception.reason ?? '';
      expect(reason.endsWith('\u2026')).toBe(true);
      expect(LONE_SURROGATE.test(reason)).toBe(false);
    });

    it('keeps a surrogate pair that ends exactly at the cut', () => {
      const marker = buildCrashJson(`${'z'.repeat(253)}\u{1F600}tail`).exception.frames[0]?.data
        ?.member;
      expect(marker).toBe(`${'z'.repeat(253)}\u{1F600}\u2026`);
      const reason = buildCrashJson(`${'z'.repeat(1021)}\u{1F600}tail`).exception.reason;
      expect(reason).toBe(`${'z'.repeat(1021)}\u{1F600}\u2026`);
    });

    it('clips the marker frame to exactly 256, for a non-Error and for an Error message', () => {
      const long = 'y'.repeat(5000);
      const forThrown = buildCrashJson(long).exception.frames[0]?.data?.member ?? '';
      const forError =
        buildCrashJson(errorWith('Error', long, undefined)).exception.frames[0]?.data?.member ?? '';
      for (const member of [forThrown, forError]) {
        expect(member).toBe(`${'y'.repeat(255)}\u2026`);
      }
      const split =
        buildCrashJson(`${'z'.repeat(254)}\u{1F600}a`).exception.frames[0]?.data?.member ?? '';
      expect(LONE_SURROGATE.test(split)).toBe(false);
      expect(split).toBe(`${'z'.repeat(254)}\u2026`);
    });
  });

  describe('a thrown function', () => {
    it('is named, not printed: reason and marker are its name', () => {
      function secret() {
        return 'application source';
      }
      const crash = buildCrashJson(secret);
      expect(crash.exception.reason).toBe('secret');
      expect(crash.exception.frames[0]?.data?.member).toBe('secret');
    });

    it('an anonymous function has no reason and is marked "Function"', () => {
      const anonymous = (
        () => () =>
          1
      )();
      const crash = buildCrashJson(anonymous);
      expect(crash.exception.reason).toBeUndefined();
      expect(crash.exception.frames[0]?.data?.member).toBe('Function');
    });

    it('is named as a cause too, and a hostile `name` does not throw', () => {
      function inner() {}
      const outer = errorWith('Error', 'outer', 'Error: outer\n    at f (/app/a.js:1:2)');
      (outer as { cause?: unknown }).cause = inner;
      expect(buildCrashJson(outer, { parseStack: parseV8Stack }).exception.cause?.reason).toBe(
        'inner',
      );
      const hostile = new Proxy(() => 1, {
        get() {
          throw new Error('hostile');
        },
      });
      expect(() => buildCrashJson(hostile)).not.toThrow();
    });
  });

  describe('a foreign-realm Error', () => {
    it('with NO stack is still an Error (tag only: no {message, stack} shape to fall back on)', () => {
      const e = runInNewContext('new RangeError("far")') as Error;
      e.stack = undefined;
      const crash = buildCrashJson(e, { parseStack: parseV8Stack });
      expect(crash.exception.name).toBe('RangeError');
      expect(crash.exception.frames.map((f) => f.data?.member)).toEqual(['far']);
    });

    it('with a non-string stack and hostile fields still reports', () => {
      const e = runInNewContext('new RangeError("far")') as Error;
      (e as { stack?: unknown }).stack = {};
      expect(buildCrashJson(e, { parseStack: parseV8Stack }).exception.name).toBe('RangeError');
    });
  });
});

describe('describeSuppressed / withSuppressed', () => {
  const aggregate = (): AggregateError => {
    const member = errorWith('Error', 'm', 'Error: m\n    at f (/app/a.js:1:1)');
    return new AggregateError([member, 'plain'], 'all');
  };

  it('one `Suppressed:` line per member: a stack, else the message, else class and message', () => {
    expect(describeSuppressed(aggregate())).toEqual([
      'Suppressed: Error: m\n    at f (/app/a.js:1:1)',
      'Suppressed: plain',
    ]);
  });

  it('is empty for anything that is not a real aggregate', () => {
    const validation = new Error('v');
    (validation as { errors?: unknown }).errors = ['x'];
    expect(describeSuppressed(validation)).toEqual([]);
    expect(describeSuppressed('str')).toEqual([]);
  });

  it('appends the lines to an existing description, or stands alone', () => {
    expect(withSuppressed('head', aggregate())).toBe(
      'head\nSuppressed: Error: m\n    at f (/app/a.js:1:1)\nSuppressed: plain',
    );
    expect(withSuppressed(undefined, aggregate())).toBe(
      'Suppressed: Error: m\n    at f (/app/a.js:1:1)\nSuppressed: plain',
    );
  });

  it('leaves the description untouched (even undefined) when there is nothing to add', () => {
    expect(withSuppressed('head', new Error('x'))).toBe('head');
    expect(withSuppressed(undefined, new Error('x'))).toBeUndefined();
  });
});

describe('report resilience (round 2)', () => {
  it('survives an enricher that throws, on the Error, link and non-Error paths', () => {
    const boom = (): never => {
      throw new Error('enricher exploded');
    };
    const err = errorWith('Error', 'outer', 'Error: outer\n    at f (a.js:1:1)');
    (err as { cause?: unknown }).cause = { code: 1 };
    const crash = buildCrashJson(err, { parseStack: parseV8Stack, enrichFrames: boom });
    expect(crash?.exception.frames[0]?.trace).toBe('at f (a.js:1:1)'); // original frames kept
    expect(crash?.exception.cause).toBeDefined();
    const plain = buildCrashJson('just a string', { parseStack: parseV8Stack, enrichFrames: boom });
    expect(plain?.exception.reason).toBe('just a string');
    expect(plain?.exception.frames.length).toBeGreaterThan(0);
  });

  it('collapses whitespace in a marker frame but keeps the raw reason', () => {
    const crash = buildCrashJson('line1\n  at x (y.js:1:2)\tend', { parseStack: parseV8Stack });
    const frame = crash?.exception.frames[0];
    expect(frame?.trace).toBe('at line1 at x (y.js:1:2) end (<unknown>)');
    expect(frame?.trace).not.toMatch(/[\n\t]/);
    expect(crash?.exception.reason).toBe('line1\n  at x (y.js:1:2)\tend');
    const err = errorWith('Error', 'a\nb', undefined as never);
    Object.defineProperty(err, 'stack', { value: undefined });
    const fromError = buildCrashJson(err, { parseStack: parseV8Stack });
    expect(fromError?.exception.frames[0]?.trace).toBe('at a b (<unknown>)');
  });
});

describe('stack headers and bounded cause text (round 2)', () => {
  it('stackWithHeader keeps a V8 stack as is and prepends Name: message to a frames-only one', () => {
    const v8 = errorWith('TypeError', 'm1', 'TypeError: m1\n    at a (/a.js:1:1)');
    expect(stackWithHeader(v8)).toBe('TypeError: m1\n    at a (/a.js:1:1)');
    const gecko = errorWith('TypeError', 'm2', 'fa@/a.js:1:1');
    expect(stackWithHeader(gecko)).toBe('TypeError: m2\nfa@/a.js:1:1');
    const noMessage = errorWith('Error', '', 'fa@/a.js:1:1');
    expect(stackWithHeader(noMessage)).toBe('fa@/a.js:1:1');
    const noStack = errorWith('Error', 'only message', undefined as never);
    Object.defineProperty(noStack, 'stack', { value: undefined });
    expect(stackWithHeader(noStack)).toBeUndefined();
  });

  it('a Suppressed line keeps the member message when the engine stack has no header', () => {
    const member = errorWith('Error', 'E2E member one', 'fa@/a.js:1:1');
    const agg = Object.assign(new Error('All promises were rejected'), {
      name: 'AggregateError',
      errors: [member],
    });
    expect(describeSuppressed(agg)).toEqual(['Suppressed: Error: E2E member one\nfa@/a.js:1:1']);
  });

  it('stackOf is undefined for a throwing getter and for a non-string stack', () => {
    const hostile = {
      get stack(): string {
        throw new Error('x');
      },
    };
    expect(stackOf(hostile)).toBeUndefined();
    expect(stackOf({ stack: 5 })).toBeUndefined();
  });

  it('describeCauseValue names a function (never its source), clips text and handles symbols', () => {
    function secret() {
      return 'SECRETSRC';
    }
    expect(describeCauseValue(secret)).toBe('Function: secret');
    expect(describeCauseValue('x'.repeat(400))).toHaveLength(256);
    expect(describeCauseValue(Symbol('s'))).toContain('Symbol(s)');
    expect(describeCauseValue({ message: 'm'.repeat(400) }).length).toBeLessThanOrEqual(256);
  });

  it('visits each object in a cause chain once, even when the cycle is not at the root', () => {
    const a = errorWith('Error', 'a', 'Error: a\n    at f (a.js:1:1)');
    const b = errorWith('Error', 'b', 'Error: b\n    at f (a.js:1:1)');
    const c = errorWith('Error', 'c', 'Error: c\n    at f (a.js:1:1)');
    (a as { cause?: unknown }).cause = b;
    (b as { cause?: unknown }).cause = c;
    (c as { cause?: unknown }).cause = b;
    const crash = buildCrashJson(a, { parseStack: parseV8Stack });
    const names: string[] = [];
    let cur = crash?.exception as { reason?: string; cause?: unknown } | undefined;
    while (cur) {
      names.push(cur.reason ?? '');
      cur = cur.cause as typeof cur;
    }
    expect(names).toEqual(['a', 'b', 'c']);
  });

  it('describes a rejected Response by status, never by URL', () => {
    const ResponseCtor = (globalThis as unknown as { Response: new (b: null, i: object) => object })
      .Response;
    const response = new ResponseCtor(null, { status: 503, statusText: 'Service Unavailable' });
    expect(describeThrown(response)).toBe('Response: HTTP 503 Service Unavailable');
    const crash = buildCrashJson(response, { parseStack: parseV8Stack });
    expect(crash?.exception.name).toBe('Response');
    expect(crash?.exception.reason).toBe('HTTP 503 Service Unavailable');
    expect(crash?.exception.frames[0]?.trace).toBe('at HTTP 503 Service Unavailable (<unknown>)');
    const fake = { [Symbol.toStringTag]: 'Response', status: '5' };
    expect(describeThrown(fake)).not.toContain('HTTP');
    expect(describeThrown(new ResponseCtor(null, { status: 404 }))).toBe('Response: HTTP 404');
    // The reason phrase is the server's: an address in it is redacted.
    const named = new ResponseCtor(null, {
      status: 403,
      statusText: 'No access for alice@example.com',
    });
    expect(describeThrown(named)).toBe('Response: HTTP 403 No access for <redacted>');
    expect(buildCrashJson(named, { parseStack: parseV8Stack })?.exception.reason).toBe(
      'HTTP 403 No access for <redacted>',
    );
    // ... and a URL with credentials in it, which the message sanitizer redacts first.
    const url = new ResponseCtor(null, {
      status: 401,
      statusText: 'see http://alice@example.com/login',
    });
    expect(describeThrown(url)).toBe(
      'Response: HTTP 401 see http://%3Credacted%3E@example.com/login',
    );
  });

  it('markerLeads puts the marker before the supplied frames; without it the frames alone locate', () => {
    const frames = [
      { function: 'layer', file: '/app/node_modules/express/layer.js', line: 1, column: 1 },
    ];
    const led = buildCrashJson('declined', {
      parseStack: parseV8Stack,
      syntheticFrames: frames,
      markerLeads: true,
    });
    expect(led?.exception.frames.map((f) => f.trace)).toEqual([
      'at declined (<unknown>)',
      'at layer (/app/node_modules/express/layer.js:1:1)',
    ]);
    const plain = buildCrashJson('declined', { parseStack: parseV8Stack, syntheticFrames: frames });
    expect(plain?.exception.frames).toHaveLength(1);
    const none = buildCrashJson('declined', { parseStack: parseV8Stack, markerLeads: true });
    expect(none?.exception.frames.map((f) => f.trace)).toEqual(['at declined (<unknown>)']);
  });

  it('bounds the reason of a synthetic link at 1024 characters', () => {
    const err = errorWith('Error', 'outer', 'Error: outer\n    at f (a.js:1:1)');
    (err as { cause?: unknown }).cause = { message: 'm'.repeat(5000) };
    const link = buildCrashJson(err, { parseStack: parseV8Stack })?.exception.cause;
    expect(link?.reason?.length).toBe(1024);
  });
});

describe('browser-extension frames', () => {
  it.each([
    'chrome-extension://abcdef/executors/200.js',
    'moz-extension://3f2a-uuid/content.js',
    'safari-web-extension://UUID/inject.js',
    'safari-extension://com.x/a.js',
    'ms-browser-extension://id/a.js',
    'CHROME-EXTENSION://ABC/a.js',
  ])('%s is an extension file and NOT a user frame', (file) => {
    expect(isExtensionFile(file)).toBe(true);
    expect(isUserFrame({ file, line: 1 })).toBe(false);
  });

  it.each([
    'https://app.example/chrome-extension://x.js',
    '/srv/chrome-extension.js',
    'chrome-extensions://a/b.js',
    'xchrome-extension://a/b.js',
    'extension://a/b.js',
    'chrome-extension:foo.js',
    'moz-extension:x',
    'webkit-masked-url://hidden/', // Safari's mask: not confirmed to be extension-only, so not counted
    'https://app.example/main.js',
  ])('%s is not an extension file, and stays a user frame', (file) => {
    expect(isExtensionFile(file)).toBe(false);
    expect(isUserFrame({ file, line: 1 })).toBe(true);
  });

  it('a stack of extension frames marks every crash frame user:false; one app frame stays user:true', () => {
    const err = new Error('x');
    err.stack = [
      'Error: x',
      '    at a (chrome-extension://abc/executors/200.js:1:2)',
      '    at b (https://app.example/main.js:3:4)',
    ].join('\n');
    const frames = buildCrashJson(err, { parseStack: parseV8Stack })?.exception.frames;
    expect(frames?.map((f) => f.user)).toEqual([false, true]);
  });

  it('isEngineFile: [native code] and a lineless <anonymous> only', () => {
    expect(isEngineFile('[native code]', undefined)).toBe(true);
    expect(isEngineFile('<anonymous>', undefined)).toBe(true);
    expect(isEngineFile('<anonymous>', 3)).toBe(false);
    expect(isEngineFile('a.js', undefined)).toBe(false);
  });
});

describe('an application that IS a browser extension (own origin)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  const loadAs = async (stack: string) => {
    vi.resetModules();
    const Real = Error;
    class Fake extends Real {
      constructor(message?: string) {
        super(message);
        this.stack = stack;
      }
    }
    vi.stubGlobal('Error', Fake);
    const mod = await import('./crash');
    vi.unstubAllGlobals();
    return mod;
  };

  it('only the module own (first) frame names the own origin, past an Error header', async () => {
    const embedded = await loadAs(
      'Error\n    at x (https://app.example/chrome-extension://abc/sdk.js:1:2)',
    );
    expect(embedded.OWN_EXTENSION_ORIGIN).toBeUndefined(); // an extension URL inside a path is not the script's scheme
    const deeper = await loadAs(
      'Error\n    at x (https://app.example/sdk.js:1:2)\n    at wrap (chrome-extension://other/w.js:1:1)',
    );
    expect(deeper.OWN_EXTENSION_ORIGIN).toBeUndefined();
    const headed = await loadAs('Error: boom\n    at x (moz-extension://u/c.js:1:2)');
    expect(headed.OWN_EXTENSION_ORIGIN).toBe('moz-extension://u');
    const safari = await loadAs(
      'global code@safari-web-extension://E2A0F1F1-AAAA-BBBB-CCCC-123456789ABC/c.js:1:2',
    );
    expect(safari.OWN_EXTENSION_ORIGIN).toBe(
      'safari-web-extension://e2a0f1f1-aaaa-bbbb-cccc-123456789abc',
    );
    expect(
      safari.isUserFrame({
        file: 'safari-web-extension://E2A0F1F1-AAAA-BBBB-CCCC-123456789ABC/c.js',
        line: 1,
      }),
    ).toBe(true);
    const none = await loadAs('');
    expect(none.OWN_EXTENSION_ORIGIN).toBeUndefined();
  });

  it('on a web page / server there is no own origin', () => {
    expect(OWN_EXTENSION_ORIGIN).toBeUndefined();
    expect(isOwnExtensionFile('chrome-extension://abc/a.js')).toBe(false);
  });

  it.each([
    ['Chromium', 'Error\n    at x (chrome-extension://ownid/content.js:1:2)'],
    ['Firefox', 'x@moz-extension://own-uuid/content.js:1:2'],
  ])('%s: frames under the own extension stay user frames; another extension is still not', async (_n, stack) => {
    const mod = await loadAs(stack);
    const own = stack.includes('chrome') ? 'chrome-extension://ownid' : 'moz-extension://own-uuid';
    expect(mod.OWN_EXTENSION_ORIGIN).toBe(own);
    expect(mod.isOwnExtensionFile(`${own}/bundle.js`)).toBe(true);
    expect(mod.isOwnExtensionFile(`${own.toUpperCase()}/bundle.js`)).toBe(true);
    expect(mod.isOwnExtensionFile(`${own}evil/bundle.js`)).toBe(false);
    expect(mod.isUserFrame({ file: `${own}/bundle.js`, line: 1 })).toBe(true);
    expect(mod.isUserFrame({ file: 'chrome-extension://other/x.js', line: 1 })).toBe(false);
  });
});

describe('describeThrown / describeCauseValue scrub before they cut (#688)', () => {
  const R = 'data:%3Credacted%3E';
  // a thrown STRING that is a whole Bun stack: its `data:` body holds a line that looks like a trailing frame, right at the 256-character cut
  const thrown = (() => {
    const tail = ['y:1:2)', '    at LEAK_SECRET (s.js:3:4)'];
    const head = ['Error: x', '    at f (data:text/javascript,const a="BODY_SECRET";'];
    const fixed = [...head, '', ...tail].join('\n').length;
    return [
      ...head,
      'p'.repeat(255 - fixed),
      ...tail,
      'more',
      'z:5:6)',
      '    at main (/app/i.js:1:2)',
    ].join('\n');
  })();

  it('a thrown string cut inside a data: body keeps none of the body', () => {
    expect(thrown.indexOf('LEAK_SECRET') + 'LEAK_SECRET (s.js:3:4)'.length).toBe(255);
    const out = describeThrown(thrown);
    expect(out).not.toContain('SECRET');
    expect(out).toContain(`at f (${R})`);
    expect(describeCauseValue(thrown)).toBe(out);
  });

  it('a cut never leaves half of the redaction marker', () => {
    const marker = 'data:%3Credacted%3E';
    for (let inside = 1; inside < marker.length; inside++) {
      const lead = 'Error: x\n    at f (';
      const out = describeThrown(
        `${lead}${'p'.repeat(255 - lead.length - 11 - inside)}\n    at f (data:text/javascript,S:1:2)\n    at g (/a.js:1:2)`,
      );
      expect(out).not.toMatch(/data:(?!%3Credacted%3E)/);
      expect(out.endsWith('…')).toBe(true);
    }
  });

  // An object or an Error carries the same text in its `message`: it must not be cut to the 1 KiB reason before it is scrubbed.
  const thrownCutAt = (cut: number) => {
    const tail = ['y:1:2)', '    at LEAK_SECRET (s.js:3:4)'];
    const head = ['Error: x', '    at f (data:text/javascript,const a="BODY_SECRET";'];
    const fixed = [...head, '', ...tail].join('\n').length;
    return [
      ...head,
      'p'.repeat(cut - fixed),
      ...tail,
      'more',
      'z:5:6)',
      '    at main (/app/i.js:1:2)',
    ].join('\n');
  };

  it.each([
    ['an object with a message', (text: string) => ({ message: text })],
    ['an Error', (text: string) => new Error(text)],
  ])('%s: the message is scrubbed before the 1 KiB reason cut', (_name, make) => {
    const value = make(thrownCutAt(1023));
    expect(describeThrown(value)).not.toContain('SECRET');
    expect(describeCauseValue(value)).not.toContain('SECRET');
  });

  it('the scrub input of a clip is bounded (8 KiB): past it the first data: opener and all after are dropped', () => {
    const huge = `Error: x\n    at f (data:text/javascript,S:1:2)\n${'    at a (/app/a.js:1:2)\n'.repeat(1000)}`;
    expect(describeThrown(huge)).toBe('Error: x');
    // within the bound, the same text is scrubbed whole, its redacted frame kept
    const whole = describeThrown(huge.slice(0, 200));
    expect(whole).toContain(R);
    expect(whole).not.toContain('text/javascript');
  });

  it('a clip cut inside a frame URL password ships none of it (#688 round 2)', () => {
    // the first frame scrubs down to a short path; the second is split by the 8 KiB bound inside its password
    const first = `    at f (/${'a'.repeat(8100)}/node_modules/x.js:1:2)`;
    const out = describeThrown(
      `Error: x\n${first}\n    at g (https://user:${'SECRET'.repeat(50)}@h.test/x.js:1:2)`,
    );
    expect(out).toContain('node_modules/x.js');
    expect(out).not.toContain('SECRET');
  });

  it('a long first frame line the bound has to drop leaves the value its label, not an empty text', () => {
    const long = `    at f (https://user:${'p'.repeat(9000)}`;
    expect(describeThrown(long)).toBe('String');
    const multi = `Boom\n${long}`;
    expect(describeThrown({ message: multi })).toBe('Object: Boom');
    expect(describeCauseValue({ message: multi })).toBe('Object: Boom');
  });

  it('a long message that merely reads like an fn@host: frame keeps its readable start (title, grouping)', () => {
    const long = `Request failed for admin@example.com: ${'x'.repeat(9000)}`;
    expect(describeThrown(long).startsWith('Request failed for admin@example.com:')).toBe(true);
    const error = new Error(long);
    error.stack = '';
    expect(buildCrashJson(error)?.exception.frames?.[0]?.data?.member).toMatch(
      /^Request failed for admin@example\.com:/,
    );
  });

  it('the marker frame of a frameless Error whose first line is a frame the bound drops is named by the Error', () => {
    const error = new Error(`    at f (https://user:${'p'.repeat(9000)}`);
    error.stack = '';
    expect(buildCrashJson(error)?.exception.frames?.[0]?.data?.member).toBe('Error');
  });

  it('the marker frame of a thrown multi-line stack ships none of a data: body (scrubbed before it is collapsed)', () => {
    const stack = [
      'Error: x',
      '    at f (data:text/javascript,const a="BODY_SECRET";',
      'y:1:2)',
      '    at main (/app/i.js:1:2)',
    ].join('\n');
    for (const value of [
      stack,
      { message: stack },
      Object.assign(new Error(stack), { stack: '' }),
    ]) {
      const member = buildCrashJson(value)?.exception.frames?.[0]?.data?.member ?? '';
      expect(member).not.toContain('BODY_SECRET');
      expect(member).toContain('data:%3Credacted%3E');
    }
  });

  it('the marker frame is scrubbed from the UNCUT text: what the scrub shortens is not lost to the 1 KiB reason cut', () => {
    const value = `    at f (/${'a'.repeat(1500)}/node_modules/x.js:1:2)\nTAIL_MARKER`;
    for (const thrown of [value, { message: value }]) {
      const member = buildCrashJson(thrown)?.exception.frames?.[0]?.data?.member ?? '';
      expect(member).toContain('node_modules/x.js');
      expect(member).toContain('TAIL_MARKER');
    }
  });

  it.each([
    'Connection to user@db.internal:5432 refused',
    'git@github.com:org/repo.git failed',
    'mail admin@example.com: bad',
    '/v1/orders returned 500: boom',
    'C:\\Users\\a\\x failed: no',
  ])('a short message (%s) keeps its exact text as a summary and as a marker frame', (message) => {
    expect(describeThrown(message)).toBe(message);
    const error = new Error(message);
    error.stack = '';
    for (const value of [message, error]) {
      expect(buildCrashJson(value)?.exception.frames?.[0]?.data?.member).toBe(message);
    }
  });

  it('a long thrown string that starts with a slash keeps its readable start at the 8 KiB bound', () => {
    const long = `/v1/orders returned 500: ${'x'.repeat(9000)}`;
    expect(describeThrown(long).startsWith('/v1/orders returned 500: xxx')).toBe(true);
    expect(describeThrown(long)).not.toBe('String');
  });

  it('a message that IS an indented stack is scrubbed before the type tag takes its leading whitespace', () => {
    const message = '    at f (data:text/javascript,SECRET\nSECRETBODY:1:2)\n    at g (/a.js:1:2)';
    for (const value of [
      { message },
      new Error(message),
      Object.assign(Object.create(null), { message }),
    ]) {
      for (const out of [describeThrown(value), describeCauseValue(value)]) {
        expect(out).not.toContain('SECRET');
        expect(out).toContain('data:%3Credacted%3E');
        expect(out).toContain('at g (/a.js:1:2)');
      }
    }
  });

  it('the marker frame of a thrown Symbol scrubs its description before collapsing it', () => {
    const member =
      buildCrashJson(Symbol('\n    at f (data:text/javascript,SECRET\nBODY:1:2)'))?.exception
        .frames?.[0]?.data?.member ?? '';
    expect(member).not.toContain('SECRET');
    expect(member).toContain('data:%3Credacted%3E');
    expect(member.startsWith('<thrown Symbol(')).toBe(true);
  });

  it('the clip bound is exactly 8 KiB: a text at it is scrubbed whole, one more character is cut and fail-closed', () => {
    const head = 'Error: x\n    at f (data:text/javascript,S:1:2)\n';
    const at = `${head}${'p'.repeat(8192 - head.length)}`;
    expect(at.length).toBe(8192);
    expect(describeThrown(at)).toContain(R);
    expect(describeThrown(`${at}p`)).toBe('Error: x');
  });
});
