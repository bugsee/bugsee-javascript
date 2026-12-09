// A seeded, bounded PROPERTY test of the report handler's privacy promise (async-origin-capture.md §15 ROUND 13): random scrubbers
// (in place, a copy, a partial copy, a frozen copy, wrong types, a deleted field, a promise from an async `before`, a throw half-way,
// garbage returned after in-place edits, and an `after` that edits in place) run through the REAL client and the REAL assembly.
// The LEAK ORACLE: every field starts with its own secret marker; a secret the handler REPLACED or REMOVED (as of the moment the
// SDK takes its result) must appear NOWHERE in the uploaded bundle (request.json, crash.json, manifest.json, every attachment). And
// every report is SENT, its request.json and manifest.json pass the collector's own validator, and the handler is told at most once.
import {
  type Bundle,
  buildCrashJson,
  createClient,
  createMemoryChunkBackend,
  createReportingRequest,
  type DetectionProvider,
  type DetectionReportSink,
  type ReportingRequest,
  type ReportMarker,
  recoverReports,
  type UploadPipeline,
} from '@bugsee/core';
import { contractErrors } from '@bugsee/e2e-kit';
import type { EnvironmentEnvelope } from '@bugsee/protocol';
import { strFromU8, unzipSync } from '@bugsee/util';
import { describe, expect, it } from 'vitest';

/** A deterministic generator (an LCG): the same seed always builds the same cases, so a failure names a reproducible one. */
function generator(seed: number) {
  let state = seed;
  const next = (): number => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
  const pick = <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)] as T;
  return { next, pick };
}

/** The report fields a scrubber may touch, each seeded with its own secret. */
const FIELDS = [
  'summary',
  'description',
  'email',
  'labels',
  'signatures',
  'attributes',
  'crash',
  'userAttachments',
] as const;
type Field = (typeof FIELDS)[number];
const secretOf = (field: Field, i: number): string => `SECRET-${field}-${i}-PII`;

/** The field holding its secret, as an application's report would. */
function seeded(field: Field, secret: string): unknown {
  switch (field) {
    case 'labels':
    case 'signatures':
      return ['kept', secret];
    case 'attributes':
      return { card: secret };
    case 'crash':
      return buildCrashJson(new Error(secret));
    case 'userAttachments':
      return [{ name: 'note.txt', data: secret }];
    default:
      return secret;
  }
}

/** A scrubbed value of the right type: what a correct scrubber writes. */
function scrubbed(field: Field): unknown {
  switch (field) {
    case 'labels':
    case 'signatures':
      return ['[R]'];
    case 'attributes':
      return { card: '[R]' };
    case 'crash':
      return buildCrashJson(new Error('[R]'));
    case 'userAttachments':
      return [{ name: 'note.txt', data: '[R]' }];
    default:
      return '[R]';
  }
}

/** A value JSON cannot hold (round 14): a cycle, a BigInt, a throwing toJSON, a throwing getter. None holds a secret. */
function unserialisable(field: Field, kind: number): unknown {
  const base = scrubbed(field);
  const holder: Record<string, unknown> =
    typeof base === 'object' && base !== null && !Array.isArray(base)
      ? { ...base }
      : { value: base };
  if (kind === 0) holder.self = holder;
  else if (kind === 1) holder.big = BigInt(1);
  else if (kind === 2)
    holder.part = {
      toJSON: () => {
        throw new Error('toJSON');
      },
    };
  else
    Object.defineProperty(holder, 'hostile', {
      enumerable: true,
      get: () => {
        throw new Error('getter');
      },
    });
  return field === 'crash' || field === 'attributes' ? holder : [holder];
}

/** A crash with a nested part the worker cannot read (round 14 E): none holds a secret. */
const NESTED_CRASH: readonly ((crash: Record<string, unknown>) => void)[] = [
  (c) => {
    c.exception = '[REDACTED]';
  },
  (c) => {
    (c.exception as Record<string, unknown>).frames = '[REDACTED]';
  },
  (c) => {
    (c.exception as Record<string, unknown>).frames = [null, 'at x', { trace: 5 }];
  },
  (c) => {
    (c.exception as Record<string, unknown>).reason = { r: 1 };
  },
  (c) => {
    (c.exception as Record<string, unknown>).cause = 'x';
  },
  (c) => {
    (c.exception as Record<string, unknown>).name = 7;
  },
];

/** Whole-field values of the wrong type a buggy scrubber writes (none holds a secret). */
const WRONG: readonly unknown[] = [
  0,
  1,
  null,
  true,
  false,
  '',
  '[REDACTED]',
  {},
  [],
  ['[R]'],
  new Set(['a']),
  new Map(),
  { length: 1 },
  () => 'x',
];

const DELETE = Symbol('delete');
type Edit = readonly [Field, unknown];

/** The edits one scrubber makes: a non-empty random subset of the fields, each scrubbed, given a wrong type, or deleted. */
function edits(g: ReturnType<typeof generator>): Edit[] {
  const chosen = FIELDS.filter(() => g.next() < 0.45);
  if (chosen.length === 0) chosen.push(g.pick(FIELDS));
  return chosen.map((field): Edit => {
    const roll = g.next();
    if (roll < 0.35) return [field, scrubbed(field)];
    if (roll < 0.65) return [field, g.pick(WRONG)];
    if (roll < 0.8) return [field, unserialisable(field, Math.floor(g.next() * 4))];
    if (roll < 0.88 && field === 'crash') {
      const crash = scrubbed('crash') as Record<string, unknown>;
      g.pick(NESTED_CRASH)(crash);
      return [field, crash];
    }
    return [field, DELETE];
  });
}

const lateSecretOf = (field: string, i: number): string => `LATE-${field}-${i}-PII`;
const LATE_FIELDS = ['summary', 'labels', 'attachment', 'sdk-attachment', 'crash', 'attributes'];

/** What an async scrubber does AFTER its first await, every edit carrying a LATE secret: none may be sent (round 14 G). */
function lateEdits(report: Record<string, unknown>, i: number): void {
  const attempt = (edit: () => void): void => {
    try {
      edit();
    } catch {
      // a field the earlier edits made a primitive or froze
    }
  };
  attempt(() => {
    report.summary = lateSecretOf('summary', i);
  });
  attempt(() => {
    (report.labels as unknown[]).push(lateSecretOf('labels', i));
  });
  attempt(() => {
    const entry = (report.userAttachments as Record<string, unknown>[])[0] as Record<
      string,
      unknown
    >;
    entry.data = lateSecretOf('attachment', i);
  });
  // An SDK attachment ENTRY (`report.attachments`, written into the bundle verbatim at assembly): unlike a user attachment, nothing
  // copies it at submit, so only the detach of the entries keeps this edit out (round 15, R9: a shallow detach let it through).
  attempt(() => {
    const entry = (report.attachments as Record<string, unknown>[])[0] as Record<string, unknown>;
    entry.data = lateSecretOf('sdk-attachment', i);
  });
  attempt(() => {
    const exception = (report.crash as { exception: Record<string, unknown> }).exception;
    exception.reason = lateSecretOf('crash', i);
  });
  attempt(() => {
    (report.attributes as Record<string, unknown>).late = lateSecretOf('attributes', i);
  });
}

/** Every reason crash.json would raise in the worker (`crash/javascript.py`, `crash/managed/common.py`); empty when it reads. */
function crashShapeErrors(crash: unknown): string[] {
  const errors: string[] = [];
  const isRecord = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!isRecord(crash)) return ['crash.json is not an object'];
  if (crash.exception_type === 'native') return [];
  const link = (e: unknown, path: string, depth: number): void => {
    if (!isRecord(e)) {
      errors.push(`${path} is not an object`);
      return;
    }
    if (e.name != null && typeof e.name !== 'string') errors.push(`${path}.name is not a string`);
    if (e.reason != null && typeof e.reason !== 'string')
      errors.push(`${path}.reason is not a string`);
    if ('frames' in e && !Array.isArray(e.frames)) errors.push(`${path}.frames is not a list`);
    for (const [k, f] of (Array.isArray(e.frames) ? e.frames : []).entries()) {
      if (!isRecord(f)) errors.push(`${path}.frames[${k}] is not an object`);
      else if (f.trace != null && typeof f.trace !== 'string')
        errors.push(`${path}.frames[${k}].trace is not a string`);
      else if (f.data != null && !isRecord(f.data))
        errors.push(`${path}.frames[${k}].data is not an object`);
    }
    if (e.cause != null && depth < 16) link(e.cause, `${path}.cause`, depth + 1);
    if (e.suppressed != null) {
      if (!Array.isArray(e.suppressed)) errors.push(`${path}.suppressed is not a list`);
      else
        for (const [k, x] of e.suppressed.entries()) link(x, `${path}.suppressed[${k}]`, depth + 1);
    }
  };
  if (!isRecord(crash.exception)) return ['exception is not an object'];
  link(crash.exception, 'exception', 0);
  if (crash.signatures != null && !Array.isArray(crash.signatures))
    errors.push('signatures is not a list');
  return errors;
}

/** Apply `edits` to a report object in place. */
function applyTo(report: Record<string, unknown>, list: readonly Edit[]): void {
  for (const [field, value] of list) {
    if (value === DELETE) delete report[field];
    else report[field] = value;
  }
}

const BEFORE_MODES = [
  'in place',
  'in place, report replaced',
  'copy',
  'frozen copy',
  'partial copy',
  'async (a promise), late edits ignored',
  'async that rejects later, late edits ignored',
  'throws half-way',
  'returns garbage after in-place edits',
] as const;
type BeforeMode = (typeof BEFORE_MODES)[number];
const GARBAGE: readonly unknown[] = [undefined, 0, 'x', [], {}, true];

interface Scrubber {
  readonly mode: string;
  readonly edits: readonly Edit[];
  /** The fields whose secret was replaced or removed when the SDK took the handler's result. */
  readonly replaced: Set<Field>;
  /** Whether it edits after its first await, every edit carrying a LATE secret that must never be sent. */
  readonly late?: boolean;
  readonly throws: boolean;
  readonly before?: (request: ReportingRequest) => unknown;
  readonly after?: (request: ReportingRequest) => void;
}

const reportOf = (request: ReportingRequest): Record<string, unknown> =>
  request.report as unknown as Record<string, unknown>;

function beforeScrubber(g: ReturnType<typeof generator>): Scrubber {
  const mode: BeforeMode = g.pick(BEFORE_MODES);
  const list = edits(g);
  const replaced = new Set<Field>(list.map(([field]) => field));
  // A partial copy keeps only some of the fields it did not touch: what it leaves out is removed too, so its secret must not return.
  const keep = new Set(FIELDS.filter((field) => !replaced.has(field) && g.next() < 0.5));
  if (mode === 'partial copy')
    for (const field of FIELDS) if (!keep.has(field)) replaced.add(field);
  const garbage = g.pick(GARBAGE);
  const before = (request: ReportingRequest): unknown => {
    switch (mode) {
      case 'in place':
        applyTo(reportOf(request), list);
        return request;
      case 'in place, report replaced': {
        const report = { ...reportOf(request) };
        applyTo(report, list);
        (request as unknown as Record<string, unknown>).report = report;
        return request;
      }
      case 'copy':
      case 'frozen copy': {
        const report = { ...reportOf(request) };
        applyTo(report, list);
        const copy = { ...request, report };
        return mode === 'copy' ? copy : Object.freeze({ ...copy, report: Object.freeze(report) });
      }
      case 'partial copy': {
        const whole = reportOf(request);
        const report: Record<string, unknown> = {
          id: whole.id,
          type: whole.type,
          severity: whole.severity,
        };
        for (const field of keep) report[field] = whole[field];
        applyTo(report, list);
        return { id: request.id, source: request.source, report };
      }
      case 'async (a promise), late edits ignored':
      case 'async that rejects later, late edits ignored':
        applyTo(reportOf(request), list);
        return (async () => {
          await Promise.resolve();
          // After the SDK took the request: never sent (a DEEPLY detached copy was), an attachment entry and the crash included.
          lateEdits(reportOf(request), request.id.length);
          if (mode !== 'async (a promise), late edits ignored') throw new Error('late rejection');
          return request;
        })();
      case 'throws half-way':
        applyTo(reportOf(request), list);
        throw new Error('scrubber bug');
      case 'returns garbage after in-place edits':
        applyTo(reportOf(request), list);
        return garbage;
    }
  };
  return {
    mode,
    edits: list,
    replaced,
    throws: mode === 'throws half-way',
    late: mode.startsWith('async'),
    before,
  };
}

const AFTER_MODES = [
  'in place',
  'in place, report replaced',
  'throws half-way',
  'deletes the report',
  'deletes the source',
] as const;

function afterScrubber(g: ReturnType<typeof generator>): Scrubber {
  const mode = g.pick(AFTER_MODES);
  const list = edits(g);
  const after = (request: ReportingRequest): void => {
    if (mode === 'deletes the report') {
      delete (request as unknown as Record<string, unknown>).report;
      return;
    }
    if (mode === 'deletes the source') {
      applyTo(reportOf(request), list);
      delete (request as unknown as Record<string, unknown>).source;
      return;
    }
    if (mode === 'in place, report replaced') {
      const report = { ...reportOf(request) };
      applyTo(report, list);
      (request as unknown as Record<string, unknown>).report = report;
      return;
    }
    applyTo(reportOf(request), list);
    if (mode === 'throws half-way') throw new Error('after bug');
  };
  return {
    mode,
    edits: list,
    // Deleting the report removes every field's secret: a minimal report is sent, its crash stripped of all content.
    replaced:
      mode === 'deletes the report' ? new Set(FIELDS) : new Set(list.map(([field]) => field)),
    throws: mode === 'throws half-way',
    after,
  };
}

const environment: EnvironmentEnvelope = {
  platform: { type: 'node', version: '20' },
  runtime: { type: 'node', version: '20.0.0' },
  sdk: { version: '1.0.0', type: 'javascript' },
};

/** Report ONE request, every field seeded with its secret, through a real client with `scrubber` installed. */
async function reportOne(i: number, scrubber: Scrubber, sourceType: 'crash' | 'error') {
  const bundles: Bundle[] = [];
  const told: string[] = [];
  // Every marker version, as the JSON a platform store writes: the LAST one is what a crash before the upload leaves on disk.
  const markers: string[] = [];
  const uploadPipeline: UploadPipeline = {
    enqueue: async (bundle) => {
      bundles.push(bundle);
      return { ok: true };
    },
    flush: async () => true,
    drop: () => {},
  };
  const client = createClient({
    uploadPipeline,
    appToken: 'tok',
    getEnvironment: () => environment,
    onError: (error) => told.push(String(error)),
    reportMarkers: {
      generation: 1,
      store: {
        put: (marker) => {
          markers.push(JSON.stringify(marker));
        },
        list: () => [],
        remove: () => {},
      },
    },
  });
  let sink: DetectionReportSink | undefined;
  const provider: DetectionProvider = {
    name: 'fuzz',
    start: (_client, submit) => {
      sink = submit;
    },
    stop: () => {},
  };
  client.addDetectionProvider(provider);
  client.setReportHandler({
    ...(scrubber.before ? { before: scrubber.before as never } : {}),
    ...(scrubber.after ? { after: scrubber.after } : {}),
  });
  client.launch();
  const request = createReportingRequest({
    source: { type: sourceType, mechanism: 'uncaught' },
    id: 'x'.repeat(i), // the late edits read the case number from it
  });
  for (const field of FIELDS) reportOf(request)[field] = seeded(field, secretOf(field, i));
  // An SDK attachment (no secret of its own: the late edit puts one in), and the user identifier: a scrubber that removes the report's
  // email must not get it back from the identifier (round 15: the fuzz never set one, so an email refilled after `before` went unseen).
  reportOf(request).attachments = [{ name: 'extra.txt', data: 'plain' }];
  client.setUserIdentifier(secretOf('email', i));
  sink?.(request);
  await client.flush();
  await client.stop();
  // The next launch: recover the last marker the report left (what a crash before its upload completed would leave).
  const recovered: Bundle[] = [];
  const last = markers.at(-1);
  if (last !== undefined) {
    await recoverReports({
      backend: createMemoryChunkBackend(),
      currentGeneration: 2,
      markers: { list: () => [JSON.parse(last) as ReportMarker], remove: () => {} },
      context: () => ({
        appToken: 'tok',
        environment,
        clock: { wallNow: () => 1, monotonicNow: () => 0 },
      }),
      uploadPipeline: {
        enqueue: async (bundle) => {
          recovered.push(bundle);
          return { ok: true };
        },
      },
      onError: () => {},
    });
  }
  return { bundles, told, markers, recovered };
}

const SEEDS = [11, 12, 13];
const CASES_PER_SEED = 120;

/** Check one reported case against the oracle; `where` names it reproducibly. */
function judge(
  i: number,
  scrubber: Scrubber,
  {
    bundles,
    told,
    markers,
    recovered,
  }: { bundles: Bundle[]; told: string[]; markers: string[]; recovered: Bundle[] },
  where: string,
  tellsAllowed: number,
) {
  expect(bundles, where).toHaveLength(1);
  const files = unzipSync((bundles[0] as Bundle).body as Uint8Array);
  const secrets = [...scrubber.replaced].map((field) => secretOf(field, i));
  if (scrubber.late) secrets.push(...LATE_FIELDS.map((field) => lateSecretOf(field, i)));
  for (const secret of secrets) {
    for (const [name, bytes] of Object.entries(files)) {
      expect(strFromU8(bytes).includes(secret), `${where}: ${secret} in ${name}`).toBe(false);
    }
  }
  // The marker a crash before the upload would leave, and the bundle the next launch uploads from it: nothing replaced there either.
  expect(markers.length, `${where}: markers`).toBeGreaterThan(0);
  expect(recovered, `${where}: recovered`).toHaveLength(1);
  const recoveredFiles = unzipSync((recovered[0] as Bundle).body as Uint8Array);
  for (const secret of secrets) {
    expect(
      (markers.at(-1) as string).includes(secret),
      `${where}: ${secret} in the last marker`,
    ).toBe(false);
    for (const [name, bytes] of Object.entries(recoveredFiles)) {
      expect(strFromU8(bytes).includes(secret), `${where}: ${secret} in recovered ${name}`).toBe(
        false,
      );
    }
  }
  // crash.json, live and recovered, is one the worker reads without raising.
  for (const members of [files, recoveredFiles]) {
    const crash = members['crash.json'];
    if (crash !== undefined)
      expect(crashShapeErrors(JSON.parse(strFromU8(crash))), where).toEqual([]);
  }
  const request = JSON.parse(strFromU8(files['request.json'] as Uint8Array));
  const manifest = JSON.parse(strFromU8(files['manifest.json'] as Uint8Array));
  expect(contractErrors('requestJson', request), where).toEqual([]);
  expect(contractErrors('manifestJson', manifest), where).toEqual([]);
  // The manifest attrs are attribute values only (a string, a finite number, a boolean or a list of strings), whatever a handler wrote.
  for (const value of Object.values(manifest.attrs as Record<string, unknown>)) {
    const ok =
      ['string', 'boolean'].includes(typeof value) ||
      (typeof value === 'number' && Number.isFinite(value)) ||
      (Array.isArray(value) && value.every((item) => typeof item === 'string'));
    expect(ok, `${where}: attrs value ${JSON.stringify(value)}`).toBe(true);
  }
  // One ENTRY of a list that is not an attachment (`['[R]']` as userAttachments) is told by the attachment resolver, one per entry, as for any
  // report: that is about the entry, not the request's shape, so it is not counted here.
  // Likewise the ENTRIES of labels / signatures that are not strings (a list holding an object): one diagnostic about entries, whatever
  // else was told about the request. And the report ATTRIBUTES that are not attribute values (an object an unserialisable scrubber left
  // in the bag): one diagnostic about entries too.
  const entriesOnly = (t: string): boolean =>
    t
      .replace(/^Error: /, '')
      .split('; ')
      .every(
        (part) =>
          /^Report \w+: \d+ of \d+ entries are not strings: not sent$/.test(part) ||
          /^Report attributes left out \(.+\): \d+ of \d+$/.test(part),
      );
  const shape = told.filter((t) => !t.startsWith('Error: Report attachment ') && !entriesOnly(t));
  expect(shape.length, `${where}: told ${JSON.stringify(told)}`).toBeLessThanOrEqual(tellsAllowed);
  if (scrubber.throws) {
    expect(told, where).toContain(scrubber.before ? 'Error: scrubber bug' : 'Error: after bug');
    // A throwing `before` is told twice (round 14): its error, and what the SDK sent.
    if (scrubber.before)
      expect(told, where).toContain(
        'Error: ReportHandler.before threw: the report was sent as the request stood when it threw',
      );
  }
}

describe('the report handler never sends what it scrubbed (seeded property test, real client + assembly)', () => {
  it('the oracle can see a leak: an untouched field keeps its secret in the bundle', async () => {
    const i = 0;
    const result = await reportOne(
      i,
      { mode: 'no-op', edits: [], replaced: new Set(), throws: false, before: (r) => r },
      'error',
    );
    const files = unzipSync((result.bundles[0] as Bundle).body as Uint8Array);
    const all = Object.values(files)
      .map((bytes) => strFromU8(bytes))
      .join('\n');
    // Every field reaches the bundle, `report.attributes` included (the manifest attrs, since the owner's fix of 2026-12-06).
    for (const field of FIELDS) {
      expect(all, field).toContain(secretOf(field, i));
    }
    expect(result.told).toEqual([]);
  });

  for (const seed of SEEDS) {
    it(`seed ${seed}: \`before\`, every mode: sent once, contract-valid, nothing replaced is sent, told at most once`, async () => {
      const g = generator(seed);
      const modes = new Set<string>();
      for (let i = 1; i <= CASES_PER_SEED; i++) {
        const scrubber = beforeScrubber(g);
        modes.add(scrubber.mode);
        const where = `seed ${seed}, case ${i}, ${scrubber.mode}: ${JSON.stringify(scrubber.edits.map(([f, v]) => [f, v === DELETE ? 'DELETE' : String(v)]))}`;
        judge(
          i,
          scrubber,
          await reportOne(i, scrubber, g.pick(['crash', 'error'])),
          where,
          scrubber.throws ? 2 : 1,
        );
      }
      expect([...modes].sort()).toEqual([...BEFORE_MODES].sort()); // every mode was exercised
    });

    it(`seed ${seed}: \`after\` editing in place: sent once, contract-valid, nothing replaced is sent; assembly tells once (and a throw once)`, async () => {
      const g = generator(seed + 100);
      const modes = new Set<string>();
      for (let i = 1; i <= CASES_PER_SEED; i++) {
        const scrubber = afterScrubber(g);
        modes.add(scrubber.mode);
        const where = `seed ${seed}, case ${i}, after ${scrubber.mode}: ${JSON.stringify(scrubber.edits.map(([f, v]) => [f, v === DELETE ? 'DELETE' : String(v)]))}`;
        judge(
          i,
          scrubber,
          await reportOne(i, scrubber, g.pick(['crash', 'error'])),
          where,
          scrubber.throws ? 2 : 1,
        );
      }
      expect([...modes].sort()).toEqual([...AFTER_MODES].sort());
    });
  }
});
