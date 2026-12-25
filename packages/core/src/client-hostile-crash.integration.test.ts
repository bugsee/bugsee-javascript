import { strFromU8, unzipSync } from '@bugsee/util';
import { describe, expect, it } from 'vitest';
import { encodeRequestForMarker, reportChangeSignature } from './attachments';
import { createClient } from './client';
import { cpuNowMs } from './cpu-clock.test-helper';
import { buildCrashJson, type CrashJson } from './crash';
import { detectedReportSignature } from './detected-report-limiter';
import { createReportingRequest, type ReportingRequest } from './reporting';

// Round 15: a report handler that leaves a crash whose parts are SHARED (`suppressed: [e, e]`) or GENERATED (a getter that makes a fresh
// object on every read) made every JSON walk of it exponential or endless; an `after` handler doing so took a Node host down with "heap
// out of memory". Every shape below, left by `before` or by `after`, is sent, in bounded time, and the host survives.

type Bundle = { body: Uint8Array };

function setup() {
  const sent: Bundle[] = [];
  const errors: unknown[] = [];
  const client = createClient({
    uploadPipeline: {
      enqueue: async (bundle: Bundle) => {
        sent.push(bundle);
        return { ok: true };
      },
      flush: async () => true,
      drop: () => {},
    } as never,
    appToken: 't',
    getEnvironment: () =>
      ({
        platform: { type: 'web', version: '1' },
        runtime: { type: 'web', version: '' },
        sdk: { version: '0', type: 'javascript' },
      }) as never,
    scheduler: { setInterval: () => 'h', clearInterval: () => {} },
    onError: (error: unknown) => errors.push(error),
  });
  client.launch();
  const files = (index = 0): Record<string, string> => {
    const raw = unzipSync((sent[index] as Bundle).body);
    return Object.fromEntries(Object.entries(raw).map(([name, data]) => [name, strFromU8(data)]));
  };
  return { client, sent, errors, files };
}

type Exception = Record<string, unknown>;

// Each case below took 1 to 170 ms in a run at a load average of about 850 (other worktrees' builds), with outliers of 543 and 647 ms
// in earlier runs: the bound only has to tell bounded from unbounded (2^64 visits, a heap out of memory), so it leaves that load room.
// The pure walkers are held to 200 ms in `bounded-json.test.ts` and `crash-wire.test.ts`.
const BOUNDED_MS = 2_000;

/** The hostile edits, each applied to the report's own exception. Each MAKES its parts first (outside the timed report). */
const SHAPES: Array<[string, () => (exception: Exception) => void]> = [
  [
    'suppressed = [e, e]',
    () => (e) => {
      e.suppressed = [e, e];
    },
  ],
  [
    'suppressed = [e, e, e] and cause = e',
    () => (e) => {
      e.suppressed = [e, e, e];
      e.cause = e;
    },
  ],
  [
    'a fan-out 2 chain 64 deep below it',
    () => {
      let at: Exception = { name: 'L0', frames: [] };
      for (let i = 1; i < 64; i += 1)
        at = { name: `L${i}`, frames: [], cause: at, suppressed: [at, at] };
      return (e) => {
        e.cause = at;
      };
    },
  ],
  [
    'a cause chain 1M deep',
    () => {
      let at: Exception = { name: 'Bottom', frames: [] };
      for (let i = 0; i < 1_000_000; i += 1) at = { name: 'D', frames: [], cause: at };
      return (e) => {
        e.cause = at;
      };
    },
  ],
  [
    '1M suppressed links',
    () => {
      const links = Array.from({ length: 1_000_000 }, () => ({ name: 'S', frames: [] }));
      return (e) => {
        e.suppressed = links;
      };
    },
  ],
  [
    '1M frames',
    () => {
      const frames = Array.from({ length: 1_000_000 }, () => ({ trace: 'at m' }));
      return (e) => {
        e.frames = frames;
      };
    },
  ],
  [
    'getters that make a fresh tree on every read',
    () => {
      const fresh = (n: number): Exception => ({
        name: `F${n}`,
        frames: [],
        get cause() {
          return fresh(n + 1);
        },
        get suppressed() {
          return [fresh(n + 1), fresh(n + 1)];
        },
      });
      return (e) => {
        Object.defineProperty(e, 'cause', {
          get: () => fresh(0),
          enumerable: true,
          configurable: true,
        });
      };
    },
  ],
];

// An ASYNC `before` is copied when it settles (the detach: it may keep editing its object), so its copy is a walk of its own.
describe.each([
  'before',
  'after',
  'async before',
] as const)('a crash a `%s` handler leaves hostile', (hook) => {
  it.each(SHAPES)('%s: the report is sent, in bounded time', async (_name, make) => {
    const { client, sent, files } = setup();
    const edit = make();
    const handler = (request: ReportingRequest): ReportingRequest => {
      edit((request.report.crash as CrashJson).exception as unknown as Exception);
      return request;
    };
    client.setReportHandler(
      hook === 'async before'
        ? // an async `before` is outside the declared type; the client tolerates it (it detaches what it settles to)
          ({ before: async (request: ReportingRequest) => handler(request) } as never)
        : { [hook]: handler },
    );
    const started = cpuNowMs();
    await client.logException(new Error('hostile'));
    // The SDK's whole report (every walk, assembly, zip), with no test work in it. BOUNDED_MS is generous on purpose: unbounded was
    // 2^64 visits or a heap out of memory, never seconds.
    expect(cpuNowMs() - started).toBeLessThan(BOUNDED_MS);
    expect(sent).toHaveLength(1);
    const crash = JSON.parse(files()['crash.json'] as string);
    expect(crash.exception.name).toBe('Error');
    expect(JSON.parse(files()['request.json'] as string).summary).toContain('hostile');
  });
});

// The detach of an ASYNC `before` copies every field it kept (round 14): an attribute bag or an attachment entry's nested value is a
// JSON copy too, so a shared or generated one is copied under the same budget (unbounded, `[at, at]` 64 deep was 2^64 visits).
describe('an async `before` that leaves a hostile field', () => {
  const fanOut = (): Exception => {
    let at: Exception = { leaf: 'v' };
    for (let i = 0; i < 64; i += 1) at = { a: at, b: at };
    return at;
  };
  it.each([
    [
      'attributes',
      (request: ReportingRequest) => {
        request.report.attributes = { bag: fanOut() } as never;
      },
    ],
    [
      'an attachment entry',
      (request: ReportingRequest) => {
        (request.report as unknown as Record<string, unknown>).attachments = [
          { name: 'a.json', data: 'x', meta: fanOut() },
        ];
      },
    ],
  ] as const)('%s: the report is sent, in bounded time', async (_name, edit) => {
    const { client, sent, files } = setup();
    client.setReportHandler({
      before: (async (request: ReportingRequest) => {
        edit(request);
        return request;
      }) as never,
    });
    const started = cpuNowMs();
    await client.logException(new Error('hostile field'));
    expect(cpuNowMs() - started).toBeLessThan(BOUNDED_MS);
    expect(sent).toHaveLength(1);
    expect(JSON.parse(files()['request.json'] as string).summary).toContain('hostile field');
  });
});

describe('every other walk of a hostile request is bounded', () => {
  const hostile = (): ReportingRequest => {
    const request = createReportingRequest({
      source: { type: 'error', mechanism: 'programmatic' },
      thrown: new Error('x'),
    });
    request.report.crash = buildCrashJson(new Error('x'));
    const exception = request.report.crash.exception as unknown as Exception;
    let at: Exception = { name: 'L0', frames: [] };
    for (let i = 1; i < 64; i += 1)
      at = { name: `L${i}`, frames: [], cause: at, suppressed: [at, at] };
    exception.suppressed = [at, at];
    request.report.attributes = { bag: [at, at] } as never;
    (request.report as unknown as Record<string, unknown>).extra = [at, at];
    exception.frames = Array.from({ length: 1_000_000 }, () => ({ trace: 'at f', user: false }));
    return request;
  };

  const timed = <T>(run: () => T): T => {
    const started = cpuNowMs();
    const out = run();
    expect(cpuNowMs() - started).toBeLessThan(BOUNDED_MS);
    return out;
  };

  it('the recovery marker encoding (and Electron and WebView, which share it)', () => {
    const encoded = timed(() => encodeRequestForMarker(hostile()));
    expect(typeof JSON.stringify(encoded)).toBe('string');
    expect((encoded.report.crash as { exception: { name: string } }).exception.name).toBe('Error');
  });

  it("one marker's fields share ONE budget: ten fields of 10k values keep 25k in all, not 100k", () => {
    const request = createReportingRequest({
      source: { type: 'error', mechanism: 'programmatic' },
    });
    const fields = request.report as unknown as Record<string, unknown>;
    for (let i = 0; i < 10; i += 1) fields[`f${i}`] = Array.from({ length: 10_000 }, () => 0);
    const encoded = encodeRequestForMarker(request).report as unknown as Record<string, unknown>;
    let kept = 0;
    for (let i = 0; i < 10; i += 1)
      kept += ((encoded[`f${i}`] as unknown[] | undefined) ?? []).length;
    expect(kept).toBeGreaterThan(20_000);
    expect(kept).toBeLessThan(25_000);
    expect(encoded.f0).toHaveLength(10_000); // the first fields whole, the budget spent on the later ones
  });

  it('the change signature: over the budget is "changed" (undefined), never a hang', () => {
    expect(timed(() => reportChangeSignature(hostile()))).toBeUndefined();
  });

  it("the flood limiter's key reads the first 1024 frames of a link", () => {
    const request = hostile();
    const frames = (request.report.crash as CrashJson).exception.frames as unknown as Array<
      Record<string, unknown>
    >;
    frames[1023] = { trace: 'at found', user: true };
    frames[1024] = { trace: 'at beyond', user: true };
    expect(timed(() => detectedReportSignature(request))).toContain('at found');
    frames[1023] = { trace: 'at f', user: false };
    expect(timed(() => detectedReportSignature(request))).not.toContain('at beyond');
  });

  it("a thrown object's reason: rendered from a bounded copy, cut and marked", () => {
    let at: Record<string, unknown> = { leaf: 'v' };
    for (let i = 0; i < 64; i += 1) at = { a: at, b: at };
    const crash = timed(() => buildCrashJson(at));
    expect(crash.exception.reason?.endsWith('…')).toBe(true);
    expect(crash.exception.reason?.startsWith('{"a":{"a":')).toBe(true);
    // a cut that is SHORT (lists 300 deep: the depth bound keeps 256 of them, about 512 characters, under the reason's own clip) is
    // still marked: the mark is the bounded copy's, not only the clip's
    let deep: unknown[] = [];
    for (let i = 0; i < 300; i += 1) deep = [deep];
    const cut = buildCrashJson(deep).exception.reason as string;
    expect(cut.length).toBeLessThan(1024);
    expect(cut.startsWith('[[[[')).toBe(true);
    expect(cut.endsWith('\u2026')).toBe(true);
    // an ordinary thrown object is its whole JSON, unmarked: far under the budget
    const plain = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, i]));
    expect(buildCrashJson(plain).exception.reason).toBe(
      JSON.stringify(plain)
        .slice(0, 1023)
        .concat(JSON.stringify(plain).length > 1024 ? '\u2026' : ''),
    );
    expect(buildCrashJson({ code: 'E1', n: [1, 2] }).exception.reason).toBe(
      '{"code":"E1","n":[1,2]}',
    );
  });
});
