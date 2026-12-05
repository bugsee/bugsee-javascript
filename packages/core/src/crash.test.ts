import type { EnvironmentEnvelope } from '@bugsee/protocol';
import { describe, expect, it, vi } from 'vitest';
import {
  applyExceptionOptions,
  buildCrashJson,
  type CrashJson,
  composeFrameEnrichers,
  describeCauseValue,
  describeSuppressed,
  describeThrown,
  type NativeCrashJson,
  stackOf,
  stackWithHeader,
  stampCrashProvenance,
  withSuppressed,
} from './crash';
import { runInNewContext } from './foreign-realm.test-helper';
import { parseV8Stack, type StackFrame } from './stack';

function errorWith(name: string, message: string, stack: string | undefined): Error {
  const e = new Error(message);
  e.name = name;
  e.stack = stack;
  return e;
}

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

    it("treats a frame with no file as the user's", () => {
      expect(framesOf('Error: x\n    at <anonymous>').every((f) => f.user)).toBe(true);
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

  describe('the marker frame when there is nothing to name it by', () => {
    it.each([
      ['an empty string', ''],
      ['whitespace', '  \n '],
      ['an opaque object', new Map()],
    ])('exists for %s, so the report still has a grouping location', (_l, value) => {
      const frames = buildCrashJson(value).exception.frames;
      expect(frames).toHaveLength(1);
      expect(frames[0]?.data?.member).toBe('<no message>');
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

    it('does NOT mark a frameless cause: the worker signs the cause chain, and a message with an id would split issues', () => {
      const outer = errorWith('Error', 'outer', 'Error: outer\n    at f (/app/a.js:1:2)');
      (outer as { cause?: unknown }).cause = errorWith('Error', 'inner', undefined);
      const crash = buildCrashJson(outer, { parseStack: parseV8Stack });
      expect(crash.exception.cause?.frames).toEqual([]);
      expect(crash.exception.frames[0]?.trace).toContain('at f ');
    });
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

    it('an anonymous function has no reason and the empty marker', () => {
      const anonymous = (
        () => () =>
          1
      )();
      const crash = buildCrashJson(anonymous);
      expect(crash.exception.reason).toBeUndefined();
      expect(crash.exception.frames[0]?.data?.member).toBe('<no message>');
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
