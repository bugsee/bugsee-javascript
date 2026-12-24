import type { EnvironmentEnvelope, FileType } from '@bugsee/protocol';
import { strFromU8, unzipSync } from '@bugsee/util';
import { describe, expect, it, vi } from 'vitest';
import {
  assembleBundle,
  type BundleAssemblyContext,
  buildManifest,
  buildReportMembers,
  readableRequest,
  snapshotRequestContext,
} from './bundle-assembler';
import { CaptureDataEntryBase } from './capture-data-entry';
import type { CaptureDataEntry } from './contracts';
import type { CrashJson, NativeCrashJson } from './crash';
import { createReportingRequest } from './reporting';

const env: EnvironmentEnvelope = {
  platform: { type: 'web', version: '124' },
  runtime: { type: 'web', version: '' },
  sdk: { version: '1.0.0', type: 'javascript' },
};

const context = (over: Partial<BundleAssemblyContext> = {}): BundleAssemblyContext => ({
  appToken: 'tok_123',
  environment: env,
  attributes: {},
  clock: { wallNow: () => 1_700_000_000_000, monotonicNow: () => 0 },
  fileName: () => 'fixed.bundle.zip',
  ...over,
});

const entry = (type: FileType, timestamp: number, data: unknown): CaptureDataEntry =>
  new CaptureDataEntryBase(type, timestamp, data);

// Parse the request.json / manifest.json out of an assembled bundle zip.
function unzip(body: Uint8Array) {
  const files = unzipSync(body);
  const text = (name: string) => strFromU8(files[name] as Uint8Array);
  return {
    names: Object.keys(files),
    request: JSON.parse(text('request.json')),
    manifest: JSON.parse(text('manifest.json')),
    apptoken: text('apptoken'),
    text,
  };
}

describe('assembleBundle — request.json', () => {
  it('builds request.json from the report, source mechanism and environment', () => {
    const request = createReportingRequest({
      source: { type: 'crash', mechanism: 'uncaught', origin: 'window.onerror' },
      id: 'r1',
      summary: 'Boom',
      description: 'stack...',
      email: 'a@b.c',
      labels: ['p1'],
      signatures: ['sig'],
    });
    const bundle = assembleBundle(request, new Map(), context());
    expect(bundle.request).toEqual({
      type: 'crash',
      summary: 'Boom',
      severity: 5, // 'blocker' -> 5
      source: { type: 'crash', mechanism: 'uncaught', origin: 'window.onerror' },
      created_on: '2023-11-14T22:13:20.000Z',
      environment: env,
      description: 'stack...',
      labels: ['p1'],
      email: 'a@b.c',
      signatures: ['sig'],
    });
  });

  // #688: the description is scrubbed in FULL, then cut. A cut taken first can land in a multi-line `data:` body whose closer is past it,
  // leaving body lines that look like the stack's own trailing frames: the scrubber then ends the span early and ships them.
  it('scrubs a description before cutting it: a cut inside a data: body ships none of the body (#688)', () => {
    const room = 64 * 1024 - '… [truncated]'.length;
    const head = ['Error: x', '    at f (data:text/javascript,const a="BODY_SECRET_0";'];
    const tailLines = ['y:1:2)', '    at LEAK_SECRET (s.js:3:4)'];
    const fixed = [...head, '', ...tailLines].join('\n').length;
    const pad = 'p'.repeat(room - fixed);
    const description = [
      ...head,
      pad,
      ...tailLines,
      'more BODY_SECRET_1',
      'end:5:6)',
      '    at main (/app/index.js:10:5)',
    ].join('\n');
    expect(description.indexOf('LEAK_SECRET') + 'LEAK_SECRET (s.js:3:4)'.length).toBe(room);
    const request = createReportingRequest({ source: { type: 'crash' }, id: 'r1', description });
    const out = assembleBundle(request, new Map(), context()).request.description as string;
    expect(out).not.toContain('SECRET');
    expect(out).toContain('at f (data:%3Credacted%3E)');
    expect(out).toContain('at main (/app/index.js:10:5)');
  });

  it('never leaves half of the data: redaction marker at the cut, whatever the cut lands in (#688)', () => {
    const marker = 'data:%3Credacted%3E';
    const room = 64 * 1024 - '… [truncated]'.length;
    for (let inside = 1; inside < marker.length; inside++) {
      // the scrubbed frame's marker starts `inside` characters before the cut
      const site = '    at f (';
      const filler = 'p'.repeat(room - site.length - inside - 'Error: x\n'.length - 1);
      const description = `Error: x\n${filler}\n${site}data:text/javascript,SECRET:1:2)\n    at g (/a.js:1:2)`;
      const request = createReportingRequest({ source: { type: 'crash' }, id: 'r1', description });
      const out = assembleBundle(request, new Map(), context()).request.description as string;
      expect(out).not.toMatch(/data:(?!%3Credacted%3E)/);
      expect(out).not.toContain('SECRET');
    }
  });

  it('defaults the summary from the issue type when absent', () => {
    const crash = createReportingRequest({ source: { type: 'crash' }, id: 'r1' });
    expect(assembleBundle(crash, new Map(), context()).request.summary).toBe('Crash');
    // error-class triggers (error/assert) -> issue type 'error'
    const error = createReportingRequest({ source: { type: 'error' }, id: 'r2' });
    expect(assembleBundle(error, new Map(), context()).request.summary).toBe('Error');
    // everything else -> issue type 'bug'
    const bug = createReportingRequest({ source: { type: 'code_upload' }, id: 'r3' });
    expect(assembleBundle(bug, new Map(), context()).request.summary).toBe('Bug Report');
  });

  it('defaults source.mechanism to programmatic when the source has none', () => {
    const request = createReportingRequest({ source: { type: 'shake' }, id: 'r1' });
    expect(assembleBundle(request, new Map(), context()).request.source).toEqual({
      type: 'shake',
      mechanism: 'programmatic',
    });
  });

  it.each([
    ['crash', 'crash'],
    ['error', 'error'],
    ['shake', 'shake'],
    ['code_upload', 'code_upload'],
    ['unknown', 'unknown'],
  ] as const)('puts the %s TRIGGER on the wire as source.type', (trigger, expected) => {
    // The collector classifies a report by `source.type` and matches notification filters on it
    // (`source_types`). It used to be computed here, used to derive the issue type, and then dropped
    // before assembly — so every JS issue arrived with no trigger and could not match any filter.
    const request = createReportingRequest({ source: { type: trigger }, id: 'r1' });
    expect(assembleBundle(request, new Map(), context()).request.source.type).toBe(expected);
  });

  it('omits empty labels/signatures and absent description/email/origin', () => {
    const request = createReportingRequest({ source: { type: 'code_upload' }, id: 'r1' });
    const json = assembleBundle(request, new Map(), context()).request;
    expect('labels' in json).toBe(false);
    expect('signatures' in json).toBe(false);
    expect('description' in json).toBe(false);
    expect('email' in json).toBe(false);
    expect('origin' in json.source).toBe(false);
  });

  // The contract types `description` a string: JSON's null (a forwarded renderer report, a recovery marker) is absent, never `null`.
  it('omits a null description, email, summary, mechanism and origin', () => {
    const request = createReportingRequest({ source: { type: 'error' }, id: 'r1' });
    Object.assign(request.report, { description: null, email: null, summary: null });
    Object.assign(request.source, { mechanism: null, origin: null });
    const onError = vi.fn();
    const json = assembleBundle(request, new Map(), context({ onError })).request;
    expect('description' in json).toBe(false);
    expect('email' in json).toBe(false);
    expect('origin' in json.source).toBe(false);
    expect(json.source.mechanism).toBe('programmatic');
    expect(typeof json.summary).toBe('string');
    expect(JSON.stringify(json)).not.toContain('null');
    expect(onError).not.toHaveBeenCalled(); // absent is not a problem to tell
  });

  // A value of the right JavaScript type can still be one the upload contract does not take: a `before` that returns severity 'urgent',
  // a recovered marker an older SDK wrote. The collector REJECTS an issue type it does not know (and severity 'urgent' reached the wire as
  // no severity, so the server's "very low"); it is the incident, so assembly sends the nearest valid value and tells, never drops it.
  describe('request.json takes only values the upload contract declares', () => {
    const shaped = (report: Record<string, unknown>, source: Record<string, unknown> = {}) => {
      const request = createReportingRequest({
        source: { type: 'crash', mechanism: 'uncaught' },
        id: 'r1',
      });
      Object.assign(request.report, report);
      Object.assign(request.source, source);
      return request;
    };
    const assembled = (report: Record<string, unknown>, source?: Record<string, unknown>) => {
      const onError = vi.fn();
      const json = assembleBundle(shaped(report, source), new Map(), context({ onError })).request;
      return { json, told: onError.mock.calls.map(([e]) => String((e as Error).message)) };
    };

    it.each<unknown>([
      'bogus',
      'urgent',
      'toString',
      '__proto__',
      3,
      null,
    ])('a severity %j that is not a severity name is sent as the default for its type, and told', (severity) => {
      const { json, told } = assembled({ severity });
      expect(json.severity).toBe(5); // a crash's default: blocker
      expect(told).toEqual([
        `Report severity ${JSON.stringify(severity)} is not a severity name: sent as "blocker"`,
      ]);
    });

    it('a severity that is not a severity name is sent as the CONFIGURED default of its type (reportDefault*Priority)', () => {
      const onError = vi.fn();
      const defaultSeverities = { crash: 'low', error: 'medium', bug: 'critical' } as const;
      const json = assembleBundle(
        shaped({ severity: 'urgent' }),
        new Map(),
        context({ onError, defaultSeverities }),
      ).request;
      expect(json.severity).toBe(1); // low
      expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toEqual([
        'Report severity "urgent" is not a severity name: sent as "low"',
      ]);
      // A type the configuration does not name keeps the built-in default.
      const partial = assembleBundle(
        shaped({ severity: 'urgent' }),
        new Map(),
        context({ defaultSeverities: { error: 'low' } }),
      ).request;
      expect(partial.severity).toBe(5); // a crash's built-in default: blocker
    });

    it('several fields fixed: ONE diagnostic listing them all, in order', () => {
      const { json, told } = assembled(
        { type: 'banana', severity: 'urgent', labels: ['a', 1] },
        { mechanism: 42, origin: 7 },
      );
      expect(json).toMatchObject({ type: 'crash', severity: 5, labels: ['a'] });
      expect(told).toEqual([
        [
          'Report type "banana" is not an issue type: sent as "crash"',
          'Report labels: 1 of 2 entries are not strings: not sent',
          'Report source origin is not a string: not sent',
          'Report severity "urgent" is not a severity name: sent as "blocker"',
          'Report source mechanism 42 is not a mechanism: sent as "programmatic"',
        ].join('; '),
      ]);
    });

    it('a severity name in another case is the same severity, and not told', () => {
      const { json, told } = assembled({ severity: 'Medium' });
      expect(json.severity).toBe(2);
      expect(told).toEqual([]);
    });

    it.each([
      ['banana', { type: 'crash' }, 'crash', 5],
      ['banana', { type: 'assert' }, 'error', 3],
      [null, { type: 'shake' }, 'bug', 3],
      [7, { type: 42 }, 'bug', 3],
    ])('a type %j is replaced by the one its trigger gives (%j), and told', (type, source, expected, wireSeverity) => {
      const { json, told } = assembled({ type, severity: 'bogus' }, source);
      expect(json.type).toBe(expected);
      expect(json.severity).toBe(wireSeverity); // the default of the type it is sent as (blocker for a crash, else high)
      expect(json.summary).toBe({ crash: 'Crash', error: 'Error', bug: 'Bug Report' }[expected]); // so is a missing summary
      const sentAs = expected === 'crash' ? 'blocker' : 'high';
      // A trigger the contract does not declare (42) is told too, after the severity: sent as the bug's `unknown`.
      const trigger =
        source.type === 42 ? '; Report source type 42 is not a trigger: sent as "unknown"' : '';
      expect(told).toEqual([
        `Report type ${JSON.stringify(type)} is not an issue type: sent as "${expected}"; Report severity "bogus" is not a severity name: sent as "${sentAs}"${trigger}`,
      ]);
    });

    it.each(['labels', 'signatures'])('%s keep only their strings; the rest is told', (key) => {
      const { json, told } = assembled({ [key]: ['a', 1, null, { x: 1 }, 'b'] });
      expect(json[key as 'labels' | 'signatures']).toEqual(['a', 'b']);
      expect(told).toEqual([`Report ${key}: 3 of 5 entries are not strings: not sent`]);
    });

    // Round 16: a forwarded or recovered request is not checked by `before`'s neutralization; a list longer than MAX_REPORT_LIST
    // (1,000) is not walked here either (every reader walked a sparse 2^32-1 list to its length).
    it.each([
      'labels',
      'signatures',
    ])('%s longer than 1,000 entries are not sent, told, and never walked', (key) => {
      // Every index read is counted, through `get` AND `has` (round 17: `filter` asks `has` first and skips a hole without a `get`, so a
      // tripwire on `get` alone never fired and a mutant without the bound HUNG instead of failing). Past 10,000 it throws: a walk fails
      // fast, and `length` then answers 0, so whatever walks it ends.
      let reads = 0;
      const count = (prop: string | symbol): void => {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          reads += 1;
          if (reads > 10_000) throw new Error('walked'); // fails instead of hanging
        }
      };
      const long = new Proxy([] as unknown[], {
        get: (target, prop, receiver) => {
          if (prop === 'length') return reads > 10_000 ? 0 : 2 ** 32 - 1;
          count(prop);
          return Reflect.get(target, prop, receiver);
        },
        has: (target, prop) => {
          count(prop);
          return Reflect.has(target, prop);
        },
      });
      const { json, told } = assembled({ [key]: long });
      expect(key in json).toBe(false);
      expect(reads).toBe(0);
      expect(told).toEqual([`Report ${key} is longer than 1000 entries: not sent`]);
      // At the bound it is read.
      const edge = assembled({ [key]: Array.from({ length: 1_000 }, () => 'x') });
      expect(edge.json[key as 'labels']).toHaveLength(1_000);
      expect(edge.told).toEqual([]);
    });

    it.each(['labels', 'signatures'])('%s of only non-strings are not sent at all', (key) => {
      const { json } = assembled({ [key]: [1] });
      expect(key in json).toBe(false);
    });

    // A primitive is shown as JSON; anything else by its kind (round 18: JSON of a BigInt threw, of a Proxy of length 2^32-1 never ended).
    it.each([
      ['42', 42],
      ['"sendBeacon"', 'sendBeacon'],
      ['an object', { m: 1 }],
      ['a list', ['m']],
      ['a bigint', 10n],
      ['false', false],
    ] as Array<
      [string, unknown]
    >)('a mechanism shown as %s the contract does not declare is sent as programmatic, and told', (shown, mechanism) => {
      const { json, told } = assembled({}, { mechanism });
      expect(json.source.mechanism).toBe('programmatic');
      expect(told).toEqual([
        `Report source mechanism ${shown} is not a mechanism: sent as "programmatic"`,
      ]);
    });

    it('a type shown by its kind: a revoked Proxy and a list of length 2^32-1 are never serialised', () => {
      const revocable = Proxy.revocable({}, {});
      revocable.revoke();
      const huge = new Proxy([] as unknown[], {
        get: (target, key, receiver) => {
          if (key === 'length') return 2 ** 32 - 1;
          if (typeof key === 'string' && /^\d+$/.test(key)) throw new Error('walked');
          return Reflect.get(target, key, receiver);
        },
      });
      for (const [type, shown] of [
        [revocable.proxy, 'an object'], // never JSON-read
        [huge, 'a list'],
        [undefined, 'undefined'],
      ] as const) {
        const { told } = assembled({ type });
        expect(told.join()).toContain(`Report type ${shown} is not an issue type`);
      }
    });

    it.each([
      42,
      true,
      { o: 1 },
    ])('an origin %j that is not a string is not sent, and told', (origin) => {
      const { json, told } = assembled({}, { origin });
      expect('origin' in json.source).toBe(false);
      expect(told).toEqual([`Report source origin is not a string: not sent`]);
    });

    it('valid values pass as they are, and nothing is told', () => {
      const { json, told } = assembled(
        { type: 'error', severity: 'critical', labels: ['l'], signatures: ['s'] },
        { mechanism: 'http-error', origin: 'fetch' },
      );
      expect(json).toMatchObject({
        type: 'error',
        severity: 4,
        labels: ['l'],
        signatures: ['s'],
        source: { type: 'crash', mechanism: 'http-error', origin: 'fetch' },
      });
      expect(told).toEqual([]);
    });

    // Round 13: a field of the wrong type (an `after` handler, an async `before` editing after it returned, a forwarded report) threw
    // (labels = 5 lost the incident) or reached the wire (summary = {}). It is LEFT OUT, or the SDK's own default is sent, and told in the
    // one diagnostic: never put back from anywhere, so nothing a scrubber removed returns.
    it.each<[string, Record<string, unknown>, string]>([
      ['labels a number', { labels: 5 }, 'Report labels is not an array: not sent'],
      ['labels null', { labels: null }, 'Report labels is not an array: not sent'],
      ['labels a Set', { labels: new Set(['a']) }, 'Report labels is not an array: not sent'],
      ['signatures null', { signatures: null }, 'Report signatures is not an array: not sent'],
      ['signatures a string', { signatures: 'ab' }, 'Report signatures is not an array: not sent'],
      [
        'summary an object',
        { summary: { x: 1 } },
        'Report summary is not a string: sent as "Crash"',
      ],
      ['summary 0', { summary: 0 }, 'Report summary is not a string: sent as "Crash"'],
      [
        'description an object',
        { description: {} },
        'Report description is not a string: not sent',
      ],
      ['email a number', { email: 5 }, 'Report email is not a string: not sent'],
      ['crash a string', { crash: '[REDACTED]' }, 'Report crash is not an object: not sent'],
      ['crash false', { crash: false }, 'Report crash is not an object: not sent'],
      ['crash an array', { crash: [] }, 'Report crash is not an object: not sent'],
      ['attachments a number', { attachments: 5 }, 'Report attachments is not a list: not sent'],
      [
        'userAttachments a string',
        { userAttachments: '[R]' },
        'Report userAttachments is not a list: not sent',
      ],
      [
        'userAttachments an object',
        { userAttachments: { length: 1 } },
        'Report userAttachments is not a list: not sent',
      ],
    ])('%s: assembled, left out (or the default), told', (_, report, text) => {
      const onError = vi.fn();
      const bundle = assembleBundle(shaped(report), new Map(), context({ onError }));
      const json = bundle.request as unknown as Record<string, unknown>;
      expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toEqual([text]);
      const [key] = Object.keys(report) as [string];
      if (key === 'summary') expect(json.summary).toBe('Crash');
      else expect(key in json).toBe(false);
      const out = unzip(bundle.body as Uint8Array);
      expect(out.names).not.toContain('crash.json');
      expect(out.manifest.files.some((f: { type: string }) => f.type === 'attachment')).toBe(false);
      expect(out.request).toEqual(JSON.parse(JSON.stringify(json)));
    });

    it('an email of the wrong type is left out: the user identifier is used, as for an absent one', () => {
      const onError = vi.fn();
      const json = assembleBundle(
        shaped({ email: false }),
        new Map(),
        context({ onError, userIdentifier: 'u@e.com' }),
      ).request;
      expect(json.email).toBe('u@e.com');
      expect(onError).toHaveBeenCalledTimes(1);
    });

    it('every fix of one request is told in ONE diagnostic, in order', () => {
      const { told } = assembled({
        labels: 5,
        summary: 0,
        crash: 'x',
        attachments: 5,
        userAttachments: 5,
      });
      expect(told).toEqual([
        'Report labels is not an array: not sent; Report summary is not a string: sent as "Crash"; Report crash is not an object: not sent; Report attachments is not a list: not sent; Report userAttachments is not a list: not sent',
      ]);
    });

    // Round 14: a `source.type` the upload contract does not declare (an `after` handler setting 5, '' or 'x') reached request.json and
    // the collector classifies on it. It is sent as the trigger of the issue type the report is sent as, told in the one diagnostic.
    it.each<[unknown, string, string]>([
      [5, 'crash', 'crash'],
      ['', 'error', 'error'],
      ['x', 'bug', 'unknown'],
      [null, 'crash', 'crash'],
      ['toString', 'error', 'error'],
    ])('a source type %j is sent as the trigger of a %s report, told', (type, issue, sent) => {
      const { json, told } = assembled({ type: issue }, { type });
      expect(json.source.type).toBe(sent);
      expect(json.type).toBe(issue);
      expect(told).toEqual([
        `Report source type ${JSON.stringify(type)} is not a trigger: sent as "${sent}"`,
      ]);
    });

    it('a declared source type is sent as it is, untold', () => {
      for (const type of ['unknown', 'shake', 'code_dialog', 'code_upload'] as const) {
        const { json, told } = assembled({ type: 'bug' }, { type });
        expect(json.source.type).toBe(type);
        expect(told).toEqual([]);
      }
    });

    it('neither a type nor a source type: the report is a bug from an unknown trigger', () => {
      const { json, told } = assembled({ type: 'banana' }, { type: 7 });
      expect(json.type).toBe('bug');
      expect(json.source.type).toBe('unknown');
      expect(told).toEqual([
        'Report type "banana" is not an issue type: sent as "bug"; Report source type 7 is not a trigger: sent as "unknown"',
      ]);
    });

    // Round 14: a crash that cannot be serialised (a cycle, a BigInt, a throwing toJSON or getter) made assembly THROW: no bundle, no
    // report. It is sent STRIPPED to its exception names and frames (no reason, no locals), told in the one diagnostic.
    it.each<[string, () => Record<string, unknown>]>([
      [
        'a cycle',
        () => {
          const crash: Record<string, unknown> = {
            exception: { name: 'E', reason: 'SECRET', frames: [{ trace: 'at f', user: true }] },
          };
          crash.self = crash;
          return crash;
        },
      ],
      [
        'a BigInt',
        () => ({
          exception: { name: 'E', reason: 'SECRET', frames: [{ trace: 'at f', user: true }] },
          big: BigInt(1),
        }),
      ],
    ])('a crash with %s is sent stripped, the report assembled, told once', (_, make) => {
      const onError = vi.fn();
      const bundle = assembleBundle(
        shaped({ crash: make(), summary: 0 }),
        new Map(),
        context({ onError }),
      );
      const out = unzip(bundle.body as Uint8Array);
      expect(JSON.parse(out.text('crash.json'))).toEqual({
        exception_type: 'error',
        ndkCrash: false,
        handled: false,
        exception: { name: 'E', frames: [{ trace: 'at f', user: true }] },
        source_sdk: 'javascript',
        source_platform: 'web',
      });
      expect(onError).toHaveBeenCalledTimes(1);
      expect(String((onError.mock.calls[0]?.[0] as Error).message)).toMatch(
        /^Report summary is not a string: sent as "Crash"; Report crash cannot be serialised \(.+\): sent stripped to its exception names and frames$/,
      );
    });

    it('a crash whose nested parts do not fit crash.json is sent fitted, told in the one diagnostic', () => {
      const onError = vi.fn();
      const bundle = assembleBundle(
        shaped({ crash: { exception: { name: 'E', frames: '[REDACTED]', reason: 5 } } }),
        new Map(),
        context({ onError }),
      );
      const out = unzip(bundle.body as Uint8Array);
      expect(JSON.parse(out.text('crash.json')).exception).toEqual({ name: 'E', frames: [] });
      expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toEqual([
        'Report crash does not fit crash.json, parts left out: exception.reason, exception.frames',
      ]);
    });

    it('a crash whose exception is not an object sends no crash.json, told', () => {
      const onError = vi.fn();
      const bundle = assembleBundle(
        shaped({ crash: { exception: '[REDACTED]' } }),
        new Map(),
        context({ onError }),
      );
      expect(unzip(bundle.body as Uint8Array).names).not.toContain('crash.json');
      expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toEqual([
        "Report crash's exception is not an object: not sent",
      ]);
    });

    it('never throws without an onError', () => {
      const request = shaped(
        { type: 'banana', severity: 'x', labels: [1] },
        { mechanism: 1, origin: 1 },
      );
      expect(() => assembleBundle(request, new Map(), context())).not.toThrow();
    });
  });

  it('takes email from the global userIdentifier when the report has none (Android parity)', () => {
    const request = createReportingRequest({ source: { type: 'error' }, id: 'r1' });
    const json = assembleBundle(request, new Map(), context({ userIdentifier: 'alice' })).request;
    expect(json.email).toBe('alice');
  });

  it('lets a per-report email override the global userIdentifier', () => {
    const request = createReportingRequest({
      source: { type: 'error' },
      id: 'r1',
      email: 'rep@x.c',
    });
    const json = assembleBundle(request, new Map(), context({ userIdentifier: 'alice' })).request;
    expect(json.email).toBe('rep@x.c');
  });

  it('omits email when the userIdentifier is null or empty', () => {
    const request = createReportingRequest({ source: { type: 'error' }, id: 'r1' });
    expect(
      'email' in assembleBundle(request, new Map(), context({ userIdentifier: null })).request,
    ).toBe(false);
    expect(
      'email' in assembleBundle(request, new Map(), context({ userIdentifier: '' })).request,
    ).toBe(false);
  });

  it('embeds request.json verbatim in the zip', () => {
    const request = createReportingRequest({ source: { type: 'crash' }, id: 'r1' });
    const bundle = assembleBundle(request, new Map(), context());
    expect(unzip(bundle.body).request).toEqual(bundle.request);
  });
});

// Round 18: the request as assembly reads it. A request a handler kept and edited later (or a forwarded, recovered one) reaches assembly
// unchecked: each of its fields is read ONCE, guarded; what cannot be read is left out and told in the one diagnostic.
describe('readableRequest (a request assembly can read)', () => {
  const revoked = (): object => {
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    return revocable.proxy;
  };
  const throwing = (target: Record<string, unknown>, key: string): Record<string, unknown> =>
    Object.defineProperty(target, key, {
      enumerable: true,
      get(): never {
        throw new Error(`hostile ${key}`);
      },
    });
  const told = (request: unknown): string[] => {
    const onError = vi.fn();
    assembleBundle(request as never, new Map(), context({ onError }));
    return onError.mock.calls.map(([e]) => String((e as Error).message));
  };

  it('a readable request is copied field by field, with what is absent left absent (never an own `undefined`)', () => {
    const request = createReportingRequest({ source: { type: 'error' }, id: 'r1', summary: 'S' });
    const readable = readableRequest(request);
    expect(readable).not.toBe(request);
    expect(readable.id).toBe('r1');
    expect(Object.keys(readable.source)).toEqual(['type']);
    expect(Object.keys(readable.report)).not.toContain('description');
    expect(Object.keys(readable.report)).not.toContain('crash');
    expect(readable.report.summary).toBe('S');
    expect(told(request)).toEqual([]);
  });

  it('is idempotent: a request it made is returned as it is', () => {
    const readable = readableRequest(createReportingRequest({ source: { type: 'error' } }));
    expect(readableRequest(readable)).toBe(readable);
  });

  it('a report field that cannot be read is left out, the rest kept, and told ONCE (a list the report must have: sent as none)', () => {
    const request = createReportingRequest({
      source: { type: 'error' },
      summary: 'kept',
      labels: ['x'],
      email: 'a@b.c',
    });
    throwing(request.report as unknown as Record<string, unknown>, 'labels');
    throwing(request.report as unknown as Record<string, unknown>, 'email');
    const readable = readableRequest(request);
    expect(readable.report.summary).toBe('kept');
    expect(readable.report.labels).toEqual([]);
    expect(Object.keys(readable.report)).not.toContain('email');
    expect(told(request)).toEqual([
      'Report email cannot be read: not sent; Report labels cannot be read: not sent',
    ]);
  });

  it('a source field that cannot be read is left out and told', () => {
    const request = createReportingRequest({ source: { type: 'error' } });
    throwing(request.source as unknown as Record<string, unknown>, 'mechanism');
    expect(Object.keys(readableRequest(request).source)).toEqual(['type']);
    expect(told(request)).toEqual(['Report source mechanism cannot be read: not sent']);
  });

  // Round 19: a source type that is not a string is told by its KIND (never its content, never `{}` from JSON).
  it.each<[unknown, string]>([
    [{ secret: 1 }, 'an object'],
    [['x'], 'a list'],
    [Symbol('s'), 'a symbol'],
    [undefined, 'undefined'],
  ])('a source type %s is told as %s', (type, shownAs) => {
    const request = createReportingRequest({ source: { type: 'error' }, id: 'r1' });
    (request.source as { type: unknown }).type = type;
    expect(told(request)).toEqual([
      `Report source type ${shownAs} is not a trigger: sent as "error"`,
    ]);
  });

  // Round 19, item 8 (e): the source TYPE too (the trigger the wire is sent as).
  it('a source type that cannot be read: sent as the trigger of its report type, told once', () => {
    const request = createReportingRequest({ source: { type: 'error' }, id: 'r1' });
    throwing(request.source as unknown as Record<string, unknown>, 'type');
    const readable = readableRequest(request);
    expect(Object.keys(readable.source)).not.toContain('type');
    const json = assembleBundle(request, new Map(), context({ onError: vi.fn() })).request;
    expect(json.source.type).toBe('error');
    expect(told(request)).toEqual(['Report source type cannot be read: sent as "error"']);
  });

  it('a report that is not an object: sent with the defaults (no labels, no signatures), told only that', () => {
    const request = { ...createReportingRequest({ source: { type: 'error' } }), report: revoked() };
    const readable = readableRequest(request);
    expect(readable.report).toEqual({ labels: [], signatures: [] });
    expect(told(request)).toEqual([
      'Report is not an object: not sent; Report type undefined is not an issue type: sent as "error"; Report severity undefined is not a severity name: sent as "high"',
    ]);
  });

  it('a request that cannot be read at all: every part told as unreadable, the report sent with the defaults', () => {
    const request = revoked();
    const readable = readableRequest(request);
    expect(readable.report).toEqual({ labels: [], signatures: [] });
    expect(readable.source).toEqual({});
    expect(told(request)[0]).toMatch(
      /^Report source cannot be read: not sent; Report cannot be read: not sent; Report request id cannot be read: not sent; /,
    );
  });

  it('an EMPTY report that reads fine gets no defaults: what it lacks is told by the members as ever', () => {
    const request = { id: 'r', source: { type: 'error' }, report: {} };
    const readable = readableRequest(request);
    expect(readable.report).toEqual({});
  });
});

describe('assembleBundle — manifest.json & files', () => {
  const request = () => createReportingRequest({ source: { type: 'error' }, id: 'r1' });

  it('writes the root files (request.json, manifest.json, apptoken)', () => {
    const out = unzip(assembleBundle(request(), new Map(), context()).body);
    expect(out.names.sort()).toEqual(['apptoken', 'manifest.json', 'request.json']);
    expect(out.apptoken).toBe('tok_123');
  });

  it('builds the manifest with version, attrs and a file inventory per captured type', () => {
    const captured = new Map<FileType, CaptureDataEntry[]>([
      ['network', [entry('network', 100, { url: 'u' })]],
      ['log', [entry('log', 50, { message: 'hi' })]],
    ]);
    const out = unzip(
      assembleBundle(request(), captured, context({ attributes: { plan: 'pro' } })).body,
    );
    expect(out.manifest.version).toBe(2);
    expect(out.manifest.attrs).toEqual({ plan: 'pro' });
    expect(out.manifest.files).toEqual(
      expect.arrayContaining([
        { filename: 'network.json', type: 'network' },
        { filename: 'logs.json', type: 'log' },
      ]),
    );
  });

  it('serializes each captured file type to its default filename as a JSON array of payloads', () => {
    const captured = new Map<FileType, CaptureDataEntry[]>([
      ['network', [entry('network', 1, { url: 'a' }), entry('network', 2, { url: 'b' })]],
    ]);
    const out = unzip(assembleBundle(request(), captured, context()).body);
    expect(out.names).toContain('network.json');
    expect(JSON.parse(out.text('network.json'))).toEqual([{ url: 'a' }, { url: 'b' }]);
  });

  // THE SEPARATION, in the assembled bundle itself. `events.user.json` is the application's own
  // `client.event()` data; SDK-captured device input is a DIFFERENT FILE, `input.json`. Two streams in,
  // two files out, nothing crossing over.
  it('writes SDK-captured input to input.json and leaves events.user.json to client.event()', () => {
    const captured = new Map<FileType, CaptureDataEntry[]>([
      [
        'events.user',
        [entry('events.user', 1, { timestamp: 1, name: 'checkout', params: { t: 9 } })],
      ],
      [
        'input',
        [
          entry('input', 2, { timestamp: 2, id: 'g1', type: 'begin', x: 4, y: 5, tool: 1 }),
          entry('input', 3, { timestamp: 3, id: 'g1', type: 'end', x: 4, y: 5, tool: 1 }),
        ],
      ],
    ]);
    const out = unzip(assembleBundle(request(), captured, context()).body);
    expect(out.names).toContain('input.json');
    expect(out.names).toContain('events.user.json');
    // `input.json` v3: `{ version, events }`, not a bare array — a
    // consumer keys its button/scroll decoding on `version`.
    expect(JSON.parse(out.text('input.json'))).toEqual({
      version: 3,
      events: [
        { timestamp: 2, id: 'g1', type: 'begin', x: 4, y: 5, tool: 1 },
        { timestamp: 3, id: 'g1', type: 'end', x: 4, y: 5, tool: 1 },
      ],
    });
    // The user stream carries the app's event and NOTHING the SDK observed.
    expect(JSON.parse(out.text('events.user.json'))).toEqual([
      { timestamp: 1, name: 'checkout', params: { t: 9 } },
    ]);
    expect(out.text('events.user.json')).not.toContain('begin');
    // ...and the manifest routes them as two distinct file types.
    const routed = (out.manifest.files as Array<{ type: string; filename: string }>)
      .filter((f) => ['input', 'events.user'].includes(f.type))
      .map((f) => [f.type, f.filename])
      .sort();
    expect(routed).toEqual([
      ['events.user', 'events.user.json'],
      ['input', 'input.json'],
    ]);
  });

  it('wraps the performance file type as { transactions: [...] }, not a bare array', () => {
    const captured = new Map<FileType, CaptureDataEntry[]>([
      [
        'performance',
        [
          entry('performance', 1, { traceId: 't1', name: 'a' }),
          entry('performance', 2, { traceId: 't2', name: 'b' }),
        ],
      ],
      ['network', [entry('network', 3, { url: 'u' })]],
    ]);
    const out = unzip(assembleBundle(request(), captured, context()).body);
    expect(JSON.parse(out.text('performance.json'))).toEqual({
      transactions: [
        { traceId: 't1', name: 'a' },
        { traceId: 't2', name: 'b' },
      ],
    });
    // Only `performance` is object-wrapped; the other file types stay bare arrays.
    expect(JSON.parse(out.text('network.json'))).toEqual([{ url: 'u' }]);
  });

  // v3: input.json is `{ version, events }`; version 3 is stamped for THIS stream only — every
  // other file type is unaffected, whether bare-array (network) or its own wrapper (performance).
  it('stamps input.json with the input-stream version 3, and no other file type', () => {
    const captured = new Map<FileType, CaptureDataEntry[]>([
      [
        'input',
        [entry('input', 1, { timestamp: 1, id: 'g1', type: 'begin', x: 1, y: 2, tool: 2 })],
      ],
      ['performance', [entry('performance', 2, { traceId: 't', name: 'a' })]],
      ['network', [entry('network', 3, { url: 'u' })]],
    ]);
    const out = unzip(assembleBundle(request(), captured, context()).body);
    expect(JSON.parse(out.text('input.json'))).toMatchObject({ version: 3 });
    expect(JSON.parse(out.text('performance.json'))).not.toHaveProperty('version');
    expect(Array.isArray(JSON.parse(out.text('network.json')))).toBe(true);
  });

  // The geometry sidecar is the one stream whose VERSION a consumer has to read: version 1 wrote the
  // frame in display pixels and version 2 writes it in the coordinates' own units, so a bare array —
  // with no version to read — would leave a consumer guessing which it had.
  it('wraps the video.aux file type in the spec envelope, with its version', () => {
    const captured = new Map<FileType, CaptureDataEntry[]>([
      [
        'video.aux',
        [
          entry('video.aux', 1, { timestamp: 1, frameW: 1280, frameH: 720, density: 2 }),
          entry('video.aux', 2, { timestamp: 2, frameW: 720, frameH: 1280, density: 2 }),
        ],
      ],
      ['network', [entry('network', 3, { url: 'u' })]],
    ]);
    const out = unzip(assembleBundle(request(), captured, context()).body);
    expect(JSON.parse(out.text('video.aux.json'))).toEqual({
      version: 2,
      events: [
        { timestamp: 1, frameW: 1280, frameH: 720, density: 2 },
        { timestamp: 2, frameW: 720, frameH: 1280, density: 2 },
      ],
    });
    // Only the wrapped types are objects; the rest stay bare arrays.
    expect(JSON.parse(out.text('network.json'))).toEqual([{ url: 'u' }]);
  });

  it('routes video.aux to its own manifest entry, separate from the video', () => {
    const captured = new Map<FileType, CaptureDataEntry[]>([
      ['video.aux', [entry('video.aux', 1, { timestamp: 1, frameW: 1280, frameH: 720 })]],
    ]);
    const out = unzip(assembleBundle(request(), captured, context()).body);
    const routed = (out.manifest.files as Array<{ type: string; filename: string }>)
      .filter((f) => f.type === 'video.aux')
      .map((f) => f.filename);
    expect(routed).toEqual(['video.aux.json']);
  });

  it('serializes the profile file type as the single bare V8 CPU profile object (not an array)', () => {
    const cpuProfile = {
      nodes: [{ id: 1 }],
      startTime: 10,
      endTime: 70,
      samples: [1],
      timeDeltas: [0],
    };
    const captured = new Map<FileType, CaptureDataEntry[]>([
      ['profile', [entry('profile', 5, cpuProfile)]],
      ['network', [entry('network', 6, { url: 'u' })]],
    ]);
    const out = unzip(assembleBundle(request(), captured, context()).body);
    // profile.json is the bare .cpuprofile object …
    expect(JSON.parse(out.text('profile.json'))).toEqual(cpuProfile);
    // … while other file types stay bare arrays.
    expect(JSON.parse(out.text('network.json'))).toEqual([{ url: 'u' }]);
  });

  it('sets time.start to the earliest entry timestamp and time.end to now', () => {
    const captured = new Map<FileType, CaptureDataEntry[]>([
      ['log', [entry('log', 1_699_999_999_000, {}), entry('log', 1_700_000_000_000, {})]],
    ]);
    const out = unzip(assembleBundle(request(), captured, context()).body);
    expect(out.manifest.time).toEqual({ start: 1_699_999_999_000, end: 1_700_000_000_000 });
  });

  it('uses now for both time bounds and an empty file inventory when nothing was captured', () => {
    const out = unzip(assembleBundle(request(), new Map(), context()).body);
    expect(out.manifest.time).toEqual({ start: 1_700_000_000_000, end: 1_700_000_000_000 });
    expect(out.manifest.files).toEqual([]);
  });

  it('names an attachment-typed file after the type (no default filename for attachments)', () => {
    const captured = new Map<FileType, CaptureDataEntry[]>([
      ['attachment', [entry('attachment', 1, { note: 'x' })]],
    ]);
    const out = unzip(assembleBundle(request(), captured, context()).body);
    expect(out.manifest.files).toContainEqual({ filename: 'attachment', type: 'attachment' });
  });
});

describe('assembleBundle — file name', () => {
  it('uses the injected file name', () => {
    const request = createReportingRequest({ source: { type: 'crash' }, id: 'r1' });
    expect(assembleBundle(request, new Map(), context()).fileName).toBe('fixed.bundle.zip');
  });

  it('defaults to a random <20 chars>.bundle.zip name', () => {
    const request = createReportingRequest({ source: { type: 'crash' }, id: 'r1' });
    const bundle = assembleBundle(request, new Map(), context({ fileName: undefined }));
    expect(bundle.fileName).toMatch(/^[a-z0-9]{20}\.bundle\.zip$/);
  });
});

describe('assembleBundle — request context merge (framework adapters)', () => {
  const errReq = (over = {}) =>
    createReportingRequest({
      source: { type: 'error', mechanism: 'programmatic' },
      id: 'r1',
      ...over,
    });

  // #708: the id the report was created with rides in request.json (and so the create-issue body) as `idempotency_key`, so a repeat
  // of one report (a recovery after a lost outcome) is one issue. Spec: bugsee/specs#117 (1-64 chars of [A-Za-z0-9._:-]).
  describe('idempotency_key', () => {
    const keyOf = (key: string | undefined): unknown =>
      assembleBundle(errReq(), new Map(), context(key === undefined ? {} : { idempotencyKey: key }))
        .request.idempotency_key;

    it('is the context idempotencyKey, verbatim', () => {
      expect(keyOf('lq3k9x-ab12cd34')).toBe('lq3k9x-ab12cd34');
      expect(keyOf('legacy.a.b.c:1_Z')).toBe('legacy.a.b.c:1_Z');
    });

    it('is absent when the context has none (today’s behaviour)', () => {
      const request = assembleBundle(errReq(), new Map(), context()).request;
      expect('idempotency_key' in request).toBe(false);
    });

    it('is a 64-character key and no longer one; a key outside the spec alphabet is not sent', () => {
      expect(keyOf('a'.repeat(64))).toBe('a'.repeat(64));
      for (const bad of ['a'.repeat(65), '', 'has space', 'ü', 'a/b', '../x']) {
        const request = assembleBundle(
          errReq(),
          new Map(),
          context({ idempotencyKey: bad }),
        ).request;
        expect('idempotency_key' in request, JSON.stringify(bad)).toBe(false);
      }
    });
  });

  it('emits context_id and prefers the request-context user + attributes over the global ones', () => {
    const bundle = assembleBundle(
      errReq(),
      new Map(),
      context({
        userIdentifier: 'global@x.com',
        attributes: { app: 'a', shared: 'global' },
        requestContext: {
          contextId: 'ctx-1',
          user: 'req@x.com',
          attributes: { route: '/checkout', shared: 'req' },
        },
      }),
    );
    expect(bundle.request.context_id).toBe('ctx-1');
    expect(bundle.request.email).toBe('req@x.com'); // request-context user wins over the global user
    expect(unzip(bundle.body).manifest.attrs).toEqual({
      app: 'a',
      shared: 'req',
      route: '/checkout',
    });
  });

  it('falls back to the global user/attributes when the request context omits them', () => {
    const bundle = assembleBundle(
      errReq(),
      new Map(),
      context({
        userIdentifier: 'global@x.com',
        attributes: { app: 'a' },
        requestContext: { contextId: 'ctx-1' },
      }),
    );
    expect(bundle.request.context_id).toBe('ctx-1');
    expect(bundle.request.email).toBe('global@x.com');
    expect(unzip(bundle.body).manifest.attrs).toEqual({ app: 'a' });
  });

  it('treats an empty request-context user as absent — falls back to the global user', () => {
    const bundle = assembleBundle(
      errReq(),
      new Map(),
      context({ userIdentifier: 'global@x.com', requestContext: { contextId: 'ctx-1', user: '' } }),
    );
    expect(bundle.request.email).toBe('global@x.com');
  });

  it('carries the active trace_id + span_id on the report (the cross-project join key)', () => {
    const bundle = assembleBundle(
      errReq(),
      new Map(),
      context({
        requestContext: {
          contextId: 'ctx-1',
          trace: {
            traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
            spanId: '00f067aa0ba902b7',
            sampled: true,
          },
        },
      }),
    );
    expect(bundle.request.context_id).toBe('ctx-1');
    expect(bundle.request.trace_id).toBe('4bf92f3577b34da6a3ce929d0e0e4736'); // the cross-project join key
    expect(bundle.request.span_id).toBe('00f067aa0ba902b7');
  });

  // Round 20: a request context the application broke loses only the broken field, never the report; what is not a string never
  // reaches request.json (a non-string context_id failed the collector's schema). Told in request.json's one diagnostic.
  it('a revoked trace / a throwing trace getter: the report is built with its context_id, no trace, told', () => {
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    for (const requestContext of [
      { contextId: 'ctx-1', trace: revocable.proxy },
      Object.defineProperty({ contextId: 'ctx-1' }, 'trace', {
        get() {
          throw new Error('trace getter');
        },
      }),
    ]) {
      const onError = vi.fn();
      const bundle = assembleBundle(
        errReq(),
        new Map(),
        context({ onError, requestContext: requestContext as never }),
      );
      expect(bundle.request.context_id).toBe('ctx-1');
      expect('trace_id' in bundle.request).toBe(false);
      expect('span_id' in bundle.request).toBe(false);
      expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toEqual([
        'Request context trace cannot be read: not sent',
      ]);
    }
  });

  it('a contextId / trace ids that are not strings are not sent, told; the user still is', () => {
    const onError = vi.fn();
    const bundle = assembleBundle(
      errReq(),
      new Map(),
      context({
        onError,
        requestContext: {
          contextId: { toString: () => 'x' },
          user: 'req@x.com',
          trace: { traceId: 7, spanId: 's1', sampled: true },
        } as never,
      }),
    );
    expect('context_id' in bundle.request).toBe(false);
    expect('trace_id' in bundle.request).toBe(false);
    expect(bundle.request.email).toBe('req@x.com');
    expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toEqual([
      'Request context contextId is not a string: not sent; Request context trace is not { traceId, spanId } strings: not sent',
    ]);
  });

  it('a request-context user that throws or is not a string: the global user is sent, told', () => {
    for (const [requestContext, text] of [
      [
        Object.defineProperty({ contextId: 'ctx-1' }, 'user', {
          get() {
            throw new Error('user getter');
          },
        }),
        'Request context user cannot be read: not sent',
      ],
      [
        { contextId: 'ctx-1', user: { email: 'x' } },
        'Request context user is not a string: not sent',
      ],
    ] as const) {
      const onError = vi.fn();
      const bundle = assembleBundle(
        errReq(),
        new Map(),
        context({
          onError,
          userIdentifier: 'global@x.com',
          requestContext: requestContext as never,
        }),
      );
      expect(bundle.request.context_id).toBe('ctx-1');
      expect(bundle.request.email).toBe('global@x.com');
      expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toEqual([text]);
    }
  });

  it('a revoked request context: the report is still built, without any of its fields', () => {
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    const onError = vi.fn();
    const bundle = assembleBundle(
      errReq(),
      new Map(),
      context({
        onError,
        userIdentifier: 'global@x.com',
        requestContext: revocable.proxy as never,
      }),
    );
    expect(bundle.request.type).toBe('error');
    expect('context_id' in bundle.request).toBe(false);
    expect(bundle.request.email).toBe('global@x.com');
    expect(String((onError.mock.calls[0]?.[0] as Error).message)).toContain(
      'Request context contextId cannot be read: not sent',
    );
  });

  describe('snapshotRequestContext (round 20: the context read ONCE at submit, guarded, into plain values)', () => {
    it('a well-formed context: a plain copy of every field, attributes checked', () => {
      const attributes = { tenant: 'acme', n: 1, bad: 10n } as never;
      const trace = {
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: '00f067aa0ba902b7',
        sampled: true,
      };
      const told: string[] = [];
      const snapshot = snapshotRequestContext(
        { contextId: 'c', owner: 'o', user: 'u@x', attributes, trace, extra: 'ignored' },
        (t) => told.push(t),
      );
      expect(snapshot).toEqual({
        contextId: 'c',
        owner: 'o',
        user: 'u@x',
        trace: {
          traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
          spanId: '00f067aa0ba902b7',
          sampled: true,
        },
        attributes: { tenant: 'acme', n: 1 },
      });
      expect(snapshot?.attributes).not.toBe(attributes);
      expect(snapshot?.trace).not.toBe(trace);
      expect(told).toEqual([
        'Request context attributes left out (not a string, a finite number, a boolean or a list of strings): 1 of 3',
      ]);
    });

    it('no context: undefined, untold', () => {
      const told: string[] = [];
      expect(snapshotRequestContext(undefined, (t) => told.push(t))).toBeUndefined();
      expect(told).toEqual([]);
    });

    it('a minimal context: its id, empty attributes, nothing told', () => {
      const told: string[] = [];
      expect(snapshotRequestContext({ contextId: 'c' }, (t) => told.push(t))).toEqual({
        contextId: 'c',
        attributes: {},
      });
      expect(told).toEqual([]);
    });

    it('each broken field is left out and told; the rest is kept', () => {
      const context = Object.defineProperties(
        { contextId: 'c', user: 'u@x' },
        {
          attributes: {
            get() {
              throw new Error('attributes getter');
            },
          },
          owner: { value: 7 },
        },
      );
      const told: string[] = [];
      expect(snapshotRequestContext(context, (t) => told.push(t))).toEqual({
        contextId: 'c',
        user: 'u@x',
        attributes: {},
      });
      expect(told).toEqual([
        'Request context owner is not a string: not sent',
        'Request context attributes cannot be read: not sent',
      ]);
    });

    it('attributes that are not an object are left out, told', () => {
      const told: string[] = [];
      expect(
        snapshotRequestContext({ contextId: 'c', attributes: 42 }, (t) => told.push(t)),
      ).toEqual({ contextId: 'c', attributes: {} });
      expect(told).toEqual(['Request context attributes is not an object: not sent']);
    });
  });

  it('omits trace_id/span_id when the context has no active trace', () => {
    const bundle = assembleBundle(
      errReq(),
      new Map(),
      context({ requestContext: { contextId: 'ctx-1' } }),
    );
    expect(bundle.request.context_id).toBe('ctx-1');
    expect('trace_id' in bundle.request).toBe(false);
    expect('span_id' in bundle.request).toBe(false);
  });

  it('an explicit report email still wins over the request-context user', () => {
    const bundle = assembleBundle(
      errReq({ email: 'report@x.com' }),
      new Map(),
      context({
        userIdentifier: 'global@x.com',
        requestContext: { contextId: 'ctx-1', user: 'req@x.com' },
      }),
    );
    expect(bundle.request.email).toBe('report@x.com');
  });

  it("merges the report's own attributes OVER the request-context and the global ones (report wins)", () => {
    const request = errReq();
    Object.assign(request.report.attributes, {
      http_status_code: 503,
      shared: 'report',
      ok: true,
      tags: ['a', 'b'],
    });
    const onError = vi.fn();
    const bundle = assembleBundle(
      request,
      new Map(),
      context({
        onError,
        attributes: { app: 'a', shared: 'global', ctx: 'g' },
        requestContext: { contextId: 'ctx-1', attributes: { ctx: 'req', shared: 'req' } },
      }),
    );
    expect(unzip(bundle.body).manifest.attrs).toEqual({
      app: 'a',
      ctx: 'req',
      shared: 'report',
      http_status_code: 503,
      ok: true,
      tags: ['a', 'b'],
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it("merges the report's attributes over the global ones with no request context", () => {
    const request = errReq();
    request.report.attributes.app = 'mine';
    const bundle = assembleBundle(request, new Map(), context({ attributes: { app: 'a', x: 1 } }));
    expect(unzip(bundle.body).manifest.attrs).toEqual({ app: 'mine', x: 1 });
  });

  // Round 22: a report attribute left out (over 1,024 characters, not an attribute value, unreadable) let the lower layer's value of the
  // same key show through, sent as if it were the report's own. A key the report carries is the report's: one it cannot send is sent
  // with no value at all.
  it('a report attribute left out takes the key with it: no global or context value shows through under it', () => {
    const request = errReq();
    Object.assign(request.report.attributes, {
      plan: 'p'.repeat(1025),
      tier: { not: 'a value' },
      own: 'mine',
    });
    Object.defineProperty(request.report.attributes, 'role', {
      enumerable: true,
      get() {
        throw new Error('getter');
      },
    });
    const bundle = assembleBundle(
      request,
      new Map(),
      context({
        attributes: { plan: 'global', tier: 'global', role: 'global', kept: 'g' },
        requestContext: { contextId: 'c', attributes: { plan: 'ctx', role: 'ctx', other: 'c' } },
      }),
    );
    expect(unzip(bundle.body).manifest.attrs).toEqual({ kept: 'g', other: 'c', own: 'mine' });
  });

  it('leaves out a report attribute that is not an attribute value, told once by count', () => {
    const request = errReq();
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    Object.assign(request.report.attributes, {
      keep: 'v',
      big: 1n,
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      fn: () => 1,
      obj: cycle,
      mixed: ['a', 1],
      nul: null,
      zero: 0,
      no: false,
      empty: [],
    });
    Object.defineProperty(request.report.attributes, 'boom', {
      enumerable: true,
      get() {
        throw new Error('getter');
      },
    });
    const onError = vi.fn();
    const bundle = assembleBundle(request, new Map(), context({ onError }));
    expect(unzip(bundle.body).manifest.attrs).toEqual({ keep: 'v', zero: 0, no: false, empty: [] });
    expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toEqual([
      'Report attributes left out (not a string, a finite number, a boolean or a list of strings): 8 of 12',
    ]);
  });

  // Round 18 item 6: the global and request-context attributes are checked like the report's own. One value an attribute cannot be (a
  // cycle, a BigInt, a revoked Proxy) used to be spread raw into the manifest, whose serialization then threw for every report.
  it('drops a global or request-context attribute an attribute cannot be, keeps the rest, and tells once', () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    const onError = vi.fn();
    const bundle = assembleBundle(
      errReq(),
      new Map(),
      context({
        onError,
        attributes: { g: 'kept', big: 10n, cyc: cycle } as never,
        requestContext: {
          id: 'c',
          attributes: { r: ['x'], gone: revocable.proxy, g: 'over' } as never,
        } as never,
      }),
    );
    expect(unzip(bundle.body).manifest.attrs).toEqual({ g: 'over', r: ['x'] });
    expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toEqual([
      'Global attributes left out (not a string, a finite number, a boolean or a list of strings): 2 of 3; Request context attributes left out (not a string, a finite number, a boolean or a list of strings): 1 of 3',
    ]);
  });

  // Round 21: an attribute value is at most 1,024 characters (a list's entries counted together, Android parity); a longer one is left
  // out, never cut, and told by its own count beside the count of values of the wrong type.
  it('leaves out a global attribute value over 1,024 characters, told by count apart from the wrong-typed ones', () => {
    const onError = vi.fn();
    const manifest = buildManifest(
      context({
        onError,
        attributes: {
          ok: 'o'.repeat(1024),
          list: ['a'.repeat(1000), 'b'.repeat(24)],
          long: 'l'.repeat(1025),
          longList: ['a'.repeat(1000), 'b'.repeat(25)],
          big: 10n,
        } as never,
      }),
      0,
      1,
      [],
    );
    expect(manifest.attrs).toEqual({
      ok: 'o'.repeat(1024),
      list: ['a'.repeat(1000), 'b'.repeat(24)],
    });
    expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toEqual([
      'Global attributes left out (not a string, a finite number, a boolean or a list of strings): 1 of 5; Global attributes left out (longer than 1024 characters): 2 of 5',
    ]);
  });

  it('request context attributes that cannot be read are left out, told once; a throwing sink costs nothing', () => {
    const requestContext = {
      contextId: 'c',
      get attributes(): never {
        throw new Error('hostile getter');
      },
    };
    const texts: string[] = [];
    const manifest = buildManifest(
      context({
        attributes: { g: 'kept' },
        requestContext: requestContext as never,
        onError: (error) => {
          texts.push((error as Error).message);
          throw new Error('the sink throws too');
        },
      }),
      0,
      1,
      [],
    );
    expect(manifest.attrs).toEqual({ g: 'kept' });
    expect(texts).toEqual(['Request context attributes cannot be read: not sent']);
  });

  it('a global attribute set that cannot be read at all is left out, told once; the report is still built', () => {
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    const onError = vi.fn();
    const bundle = assembleBundle(
      errReq(),
      new Map(),
      context({ onError, attributes: revocable.proxy as never }),
    );
    expect(unzip(bundle.body).manifest.attrs).toEqual({});
    expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toEqual([
      'Global attributes cannot be read: not sent',
    ]);
  });

  it('keeps a `__proto__` report attribute as an own key, never a prototype', () => {
    const request = errReq();
    request.report.attributes = JSON.parse('{"__proto__":"p","a":"b"}');
    const attrs = unzip(assembleBundle(request, new Map(), context()).body).manifest.attrs;
    expect(Object.getPrototypeOf(attrs)).toBe(Object.prototype);
    expect(Object.keys(attrs)).toEqual(['__proto__', 'a']);
  });

  it('copies a list attribute (later edits of the report do not reach the bundle)', () => {
    const request = errReq();
    const tags = ['a'];
    request.report.attributes.tags = tags;
    const assembled = buildManifest(context(), 0, 1, [], request.report.attributes);
    tags.push('SECRET');
    expect(assembled.attrs).toEqual({ tags: ['a'] });
  });

  it('sends no report attributes, untold, when they are absent or null; told when not an object', () => {
    for (const [value, texts] of [
      [undefined, []],
      [null, []],
      [['x'], ['Report attributes is not an object: not sent']],
      ['x', ['Report attributes is not an object: not sent']],
    ] as const) {
      const request = errReq();
      (request.report as unknown as Record<string, unknown>).attributes = value;
      const onError = vi.fn();
      const bundle = assembleBundle(request, new Map(), context({ onError, attributes: { g: 1 } }));
      expect(unzip(bundle.body).manifest.attrs).toEqual({ g: 1 });
      expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toEqual(texts);
    }
  });

  it('sends no report attributes, told, when they cannot be listed', () => {
    const request = errReq();
    (request.report as unknown as Record<string, unknown>).attributes = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('trap');
        },
      },
    );
    const onError = vi.fn();
    const bundle = assembleBundle(request, new Map(), context({ onError, attributes: { g: 1 } }));
    expect(unzip(bundle.body).manifest.attrs).toEqual({ g: 1 });
    expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toEqual([
      'Report attributes cannot be read: not sent',
    ]);
  });

  it('omits context_id and stays global when no request context is present', () => {
    const bundle = assembleBundle(
      errReq(),
      new Map(),
      context({ userIdentifier: 'global@x.com', attributes: { app: 'a' } }),
    );
    expect(bundle.request.context_id).toBeUndefined();
    expect(bundle.request.email).toBe('global@x.com');
    expect(unzip(bundle.body).manifest.attrs).toEqual({ app: 'a' });
  });
});

describe('assembleBundle — binary file encoders (replay)', () => {
  it('routes a binary file type through its injected encoder → bytes (replay.bin)', () => {
    const events = [
      { type: 2, data: 'snapshot' },
      { type: 3, data: 'mutation' },
    ];
    const map = new Map<FileType, CaptureDataEntry[]>([
      ['replay', events.map((e, i) => entry('replay', 1000 + i, e))],
    ]);
    // A fake encoder: record what it received + emit deterministic bytes.
    let received: unknown[] | undefined;
    const encoder = (payloads: unknown[]): Uint8Array => {
      received = payloads;
      return new Uint8Array([0x1f, 0x8b, payloads.length]); // gzip-magic-ish + count
    };
    const bundle = assembleBundle(
      createReportingRequest({ source: { type: 'error' }, id: 'r' }),
      map,
      context({ fileEncoders: { replay: encoder } }),
    );

    const files = unzipSync(bundle.body);
    expect(received).toEqual(events); // the encoder got the ordered rrweb payloads
    expect(files['replay.bin']).toEqual(new Uint8Array([0x1f, 0x8b, 2])); // stored as-is (NOT JSON)
    // manifest lists it with the right type + filename.
    const manifest = JSON.parse(strFromU8(files['manifest.json'] as Uint8Array));
    expect(manifest.files).toContainEqual({ filename: 'replay.bin', type: 'replay' });
  });

  it('leaves JSON file types untouched when a binary encoder is present for another type', () => {
    const map = new Map<FileType, CaptureDataEntry[]>([
      ['log', [entry('log', 1, { message: 'hi' })]],
      ['replay', [entry('replay', 2, { type: 2 })]],
    ]);
    const bundle = assembleBundle(
      createReportingRequest({ source: { type: 'error' }, id: 'r' }),
      map,
      context({ fileEncoders: { replay: () => new Uint8Array([9]) } }),
    );
    const files = unzipSync(bundle.body);
    expect(JSON.parse(strFromU8(files['logs.json'] as Uint8Array))).toEqual([{ message: 'hi' }]);
    expect(files['replay.bin']).toEqual(new Uint8Array([9]));
  });

  it('falls back to JSON when no encoder is registered for the type', () => {
    const map = new Map<FileType, CaptureDataEntry[]>([['log', [entry('log', 1, { m: 1 })]]]);
    const bundle = assembleBundle(
      createReportingRequest({ source: { type: 'error' }, id: 'r' }),
      map,
      context({ fileEncoders: { replay: () => new Uint8Array([1]) } }), // no 'log' encoder
    );
    const files = unzipSync(bundle.body);
    expect(JSON.parse(strFromU8(files['logs.json'] as Uint8Array))).toEqual([{ m: 1 }]);
  });
});

describe('assembleBundle — the video entry names its container', () => {
  // The container is stated on the manifest entry, taken from the file's own extension, rather than left to a reader default
  // (an entry with no attrs is read by the worker and the viewer as an h264 MP4, and a WebM mislabelled that way skipped the
  // transcode it needs). `video.mp4` is the mobile-canonical name, so the default needs no transcode.
  const manifestOf = (bundle: ReturnType<typeof assembleBundle>) =>
    JSON.parse(strFromU8(unzipSync(bundle.body)['manifest.json'] as Uint8Array)) as {
      files: Array<{ filename: string; type: string; attrs?: Record<string, unknown> }>;
    };

  it('puts format "mp4" on the video entry', () => {
    const map = new Map<FileType, CaptureDataEntry[]>([
      ['video', [entry('video', 1, new Uint8Array([1, 2, 3]))]],
    ]);
    const bundle = assembleBundle(
      createReportingRequest({ source: { type: 'error' }, id: 'r' }),
      map,
      context({ fileEncoders: { video: (payloads) => payloads[0] as Uint8Array } }),
    );

    const video = manifestOf(bundle).files.find((f) => f.type === 'video');
    expect(video?.filename).toBe('video.mp4');
    expect(video?.attrs).toEqual({ format: 'mp4' });
  });

  it('leaves every other entry without attrs', () => {
    const map = new Map<FileType, CaptureDataEntry[]>([['log', [entry('log', 1, { m: 1 })]]]);
    const bundle = assembleBundle(
      createReportingRequest({ source: { type: 'error' }, id: 'r' }),
      map,
      context(),
    );

    expect(manifestOf(bundle).files.find((f) => f.type === 'log')).not.toHaveProperty('attrs');
  });
});

describe('assembleBundle — crash.json', () => {
  const crash: CrashJson = {
    exception_type: 'error',
    ndkCrash: false,
    handled: true,
    exception: {
      name: 'TypeError',
      reason: 'boom',
      frames: [
        {
          trace: 'at f (a.js:1:2)',
          user: true,
          data: { source: 'a.js', member: 'f', line: 1, column: 2 },
          debug_id: 'dbg',
        },
      ],
    },
  };

  it('writes crash.json + lists it in the manifest when the report carries a crash', () => {
    const request = createReportingRequest({ source: { type: 'error' }, id: 'r1', crash });
    const z = unzip(assembleBundle(request, new Map(), context()).body);
    expect(z.names).toContain('crash.json');
    // The written document is the report's crash PLUS the provenance the assembler stamps.
    expect(JSON.parse(z.text('crash.json'))).toEqual({
      ...crash,
      source_sdk: 'javascript',
      source_platform: 'web',
    });
    expect(z.manifest.files).toContainEqual({ filename: 'crash.json', type: 'crash' });
  });

  // JSON's absent (a forwarded renderer report, a recovery marker): null is absent, not a crash of provenance alone.
  it('omits crash.json for a null crash', () => {
    const request = createReportingRequest({ source: { type: 'error' }, id: 'r1' });
    (request.report as { crash?: unknown }).crash = null;
    const z = unzip(assembleBundle(request, new Map(), context()).body);
    expect(z.names).not.toContain('crash.json');
    expect(z.manifest.files).not.toContainEqual(expect.objectContaining({ type: 'crash' }));
  });

  it('omits crash.json entirely when the report has no crash', () => {
    const request = createReportingRequest({ source: { type: 'code_upload' }, id: 'r1' });
    const z = unzip(assembleBundle(request, new Map(), context()).body);
    expect(z.names).not.toContain('crash.json');
    expect(z.manifest.files).not.toContainEqual(expect.objectContaining({ type: 'crash' }));
  });

  // WAVE 5.4(a) — the assembler is where provenance is stamped, because it is the ONE place that holds
  // both the crash and the environment being emitted. These assert the MIRROR RULE on the real artifact:
  // whatever request.json says, crash.json must say the same, in the same bundle.
  it('mirrors request.json’s environment into crash.json — the two cannot disagree', () => {
    const request = createReportingRequest({ source: { type: 'crash' }, id: 'r1', crash });
    const z = unzip(assembleBundle(request, new Map(), context()).body);
    const written = JSON.parse(z.text('crash.json'));
    // Compared against the OTHER FILE rather than against literals: a literal would still pass if both
    // sides drifted together to the same wrong value, which is exactly what the mirror rule forbids.
    expect(written.source_sdk).toBe(z.request.environment.sdk.type);
    expect(written.source_platform).toBe(z.request.environment.platform.type);
  });

  it('follows the environment to a different runtime instead of emitting a constant', () => {
    // The canary for the assertion above. With a hard-coded 'web'/'javascript' pair, the mirror test
    // passes on the default fixture and this one fails — the platform must track its environment.
    const edge: EnvironmentEnvelope = {
      platform: { type: 'edge-light', version: '1' },
      runtime: { type: 'edge-light', version: '' },
      sdk: { version: '1.0.0', type: 'javascript' },
    };
    const request = createReportingRequest({ source: { type: 'crash' }, id: 'r1', crash });
    const z = unzip(assembleBundle(request, new Map(), context({ environment: edge })).body);
    expect(JSON.parse(z.text('crash.json')).source_platform).toBe('edge-light');
  });

  it('leaves the report’s own crash object unmutated across two assemblies', () => {
    // Capture recovery re-assembles a drained session, so the same Report can be assembled twice. If the
    // stamp mutated in place the second pass would read its own output — harmless here, but it would make
    // the crash object silently environment-dependent for every other reader that holds it.
    const request = createReportingRequest({ source: { type: 'crash' }, id: 'r1', crash });
    assembleBundle(request, new Map(), context());
    expect(request.report.crash).toEqual(crash);
    expect(request.report.crash).not.toHaveProperty('source_sdk');
  });
});

describe('assembleBundle — native crash (minidump + attachments)', () => {
  const nativeCrash: NativeCrashJson = {
    exception_type: 'native',
    ndkCrash: true,
    minidumpFile: 'dump-1.dmp',
  };
  const dmp = new Uint8Array([0x4d, 0x44, 0x4d, 0x50]); // "MDMP" minidump magic

  it('writes a native crash.json + the .dmp attachment (byte-for-byte) + manifest entries', () => {
    const request = createReportingRequest({
      source: { type: 'crash', mechanism: 'uncaught' },
      id: 'r1',
      crash: nativeCrash,
      attachments: [{ name: 'dump-1.dmp', data: dmp }],
    });
    const bundle = assembleBundle(request, new Map(), context());
    const z = unzip(bundle.body);
    // Native shape (minidumpFile) + the stamped provenance — a JS/Electron Crashpad dump has to route to
    // the javascript processor exactly like a managed one.
    expect(JSON.parse(z.text('crash.json'))).toEqual({
      ...nativeCrash,
      source_sdk: 'javascript',
      source_platform: 'web',
    });
    expect(unzipSync(bundle.body)['dump-1.dmp']).toEqual(dmp); // the .dmp is embedded raw
    expect(z.manifest.files).toContainEqual({ filename: 'crash.json', type: 'crash' });
    expect(z.manifest.files).toContainEqual({ filename: 'dump-1.dmp', type: 'attachment' });
  });

  it('omits attachment files when the report has none', () => {
    const request = createReportingRequest({ source: { type: 'error' }, id: 'r1' });
    const z = unzip(assembleBundle(request, new Map(), context()).body);
    expect(z.manifest.files).not.toContainEqual(expect.objectContaining({ type: 'attachment' }));
  });
});

describe('assembleBundle — user attachments', () => {
  it('writes each under <random20>.attachment.bgsfile and registers name + attrs in the manifest', () => {
    const bytes = new Uint8Array([9, 8, 7]);
    const request = createReportingRequest({
      source: { type: 'code_upload' },
      id: 'r1',
      userAttachments: [
        { name: 'trace', data: bytes, mimeType: 'application/x-trace', fileName: '../trace.bin' },
        { name: 'note', data: 'héllo' },
      ],
    });
    const bundle = assembleBundle(request, new Map(), context());
    const z = unzip(bundle.body);
    const entries = z.manifest.files.filter((f: { type: string }) => f.type === 'attachment');
    expect(entries).toHaveLength(2);
    expect(entries[0].filename).toMatch(/^[a-z0-9]{20}\.attachment\.bgsfile$/);
    expect(entries[0]).toMatchObject({
      type: 'attachment',
      name: 'trace',
      attrs: { name: 'trace', mimeType: 'application/x-trace', fileName: 'trace.bin' },
    });
    expect(entries[1].attrs).toEqual({ name: 'note', mimeType: 'text/plain', fileName: 'note' });
    const files = unzipSync(bundle.body);
    expect(files[entries[0].filename]).toEqual(bytes);
    expect(strFromU8(files[entries[1].filename] as Uint8Array)).toBe('héllo');
    expect(z.names).not.toContain('../trace.bin');
  });

  it('skips a report attachment whose name is reserved or taken, instead of losing the whole report', () => {
    const onError = vi.fn();
    const request = createReportingRequest({
      source: { type: 'crash' },
      id: 'r1',
      attachments: [
        { name: 'ok.dmp', data: new Uint8Array([1]) },
        { name: 'ok.dmp', data: new Uint8Array([2]) },
        { name: 'request.json', data: 'x' },
        { name: 'manifest.json', data: 'x' },
        { name: '__proto__', data: 'x' },
        { name: 42 as unknown as string, data: 'x' },
      ],
    });
    const bundle = assembleBundle(
      request,
      new Map([['log', [entry('log', 1, { m: 1 })]]]),
      context({ onError }),
    );
    const names = Object.keys(unzipSync(bundle.body));
    expect(names.filter((n) => n === 'ok.dmp')).toHaveLength(1);
    expect(unzipSync(bundle.body)['ok.dmp']).toEqual(new Uint8Array([1]));
    expect(onError).toHaveBeenCalledTimes(5);
    expect(
      unzip(bundle.body).manifest.files.filter(
        (f: { filename: string }) => f.filename === 'ok.dmp',
      ),
    ).toHaveLength(1);
  });

  // Round 19: a report attachment's DATA was handed to the zip writer unchecked. `null`, a revoked Proxy or a throwing trap lost the
  // report; `{ length: 2 ** 32 - 1 }` blocked for ~100 s; `{ length: 1e7 }` leaked two unhandled rejections; a 70,000-character name
  // failed the upload; an ArrayBuffer, a number or a plain object became a silent empty member, and a Uint16Array lost bytes.
  describe('report attachment entries are checked once (round 19)', () => {
    const revoked = (): unknown => {
      const r = Proxy.revocable({}, {});
      r.revoke();
      return r.proxy;
    };
    const fail = (): never => {
      throw new Error('trap');
    };
    const assembled = (attachments: unknown[]) => {
      const onError = vi.fn();
      const request = createReportingRequest({ source: { type: 'crash' }, id: 'r1' });
      (request.report as unknown as { attachments: unknown[] }).attachments = attachments;
      const bundle = assembleBundle(request, new Map(), context({ onError }));
      const files = unzipSync(bundle.body);
      const told = onError.mock.calls.map(([e]) => (e as Error).message);
      return { files, told, manifest: unzip(bundle.body).manifest };
    };

    it.each<[string, () => unknown]>([
      ['null', () => null],
      ['undefined', () => undefined],
      ['a number', () => 5],
      ['a plain object', () => ({ a: 1 })],
      ['an array-like of length 2^32-1', () => ({ length: 2 ** 32 - 1 })],
      ['an array-like of length 1e7', () => ({ length: 1e7 })],
      ['a list of numbers', () => [1, 2, 3]],
      ['a revoked Proxy', revoked],
      [
        'a Proxy whose every trap throws',
        () =>
          new Proxy(
            {},
            {
              get: fail,
              has: fail,
              ownKeys: fail,
              getPrototypeOf: fail,
              getOwnPropertyDescriptor: fail,
            },
          ),
      ],
    ])('data that is %s: that entry dropped, told once, the rest sent', (_name, make) => {
      const { files, told, manifest } = assembled([
        { name: 'bad.dmp', data: make() },
        { name: 'good.dmp', data: new Uint8Array([7]) },
      ]);
      expect(files['bad.dmp']).toBeUndefined();
      expect(files['good.dmp']).toEqual(new Uint8Array([7]));
      expect(
        manifest.files
          .filter((f: { type: string }) => f.type === 'attachment')
          .map((f: { filename: string }) => f.filename),
      ).toEqual(['good.dmp']);
      expect(told).toEqual([
        'Report attachment "bad.dmp" skipped: its data is not a string, an ArrayBuffer, a typed array or a DataView',
      ]);
    });

    it('an ArrayBuffer and any typed array or DataView are sent as their bytes', () => {
      const wide = new Uint16Array([1, 0x0203]);
      const buffer = new Uint8Array([9, 8, 7]).buffer;
      const window = new Uint8Array([0, 1, 2, 3, 4]).subarray(1, 3);
      const view = new DataView(new Uint8Array([5, 6, 7, 8]).buffer, 2, 2);
      const { files, told } = assembled([
        { name: 'wide.bin', data: wide },
        { name: 'buffer.bin', data: buffer },
        { name: 'window.bin', data: window },
        { name: 'view.bin', data: view },
        { name: 'text.txt', data: 'héllo' },
      ]);
      expect(told).toEqual([]);
      expect(files['wide.bin']).toEqual(new Uint8Array(wide.buffer));
      expect(files['buffer.bin']).toEqual(new Uint8Array([9, 8, 7]));
      expect(files['window.bin']).toEqual(new Uint8Array([1, 2]));
      expect(files['view.bin']).toEqual(new Uint8Array([7, 8]));
      expect(strFromU8(files['text.txt'] as Uint8Array)).toBe('héllo');
    });

    it('data over 64 MiB is dropped, told', () => {
      const big = new Uint8Array(64 * 1024 * 1024 + 1);
      const { files, told } = assembled([{ name: 'big.dmp', data: big }]);
      expect(files['big.dmp']).toBeUndefined();
      expect(told).toEqual([
        'Report attachment "big.dmp" skipped: its data is over 67108864 bytes',
      ]);
    });

    it('a string over 64 Mi characters is dropped, told', () => {
      const { files, told } = assembled([
        { name: 'big.txt', data: 'x'.repeat(64 * 1024 * 1024 + 1) },
      ]);
      expect(files['big.txt']).toBeUndefined();
      expect(told).toEqual([
        'Report attachment "big.txt" skipped: its data is over 67108864 bytes',
      ]);
    });

    it('data of exactly 64 MiB is sent', () => {
      const { files, told } = assembled([
        { name: 'edge.dmp', data: new Uint8Array(64 * 1024 * 1024) },
      ]);
      expect(told).toEqual([]);
      expect(files['edge.dmp']?.length).toBe(64 * 1024 * 1024);
      // Deflating 64 MiB: ~2.6 s locally, 34.5 s on a loaded CI coverage runner (#346), past core's 30 s default.
    }, 120_000);

    it.each<[string, string]>([
      ['longer than 255 characters', 'n'.repeat(256)],
      ['holding a control character', 'a\nb.dmp'],
      ['holding a NUL', 'a\u0000b'],
      ['holding a DEL (U+007F)', 'a\u007fb.dmp'],
      ['holding U+001F', 'a\u001fb.dmp'],
    ])('a name %s is dropped, told, the report sent', (_label, name) => {
      const { files, told } = assembled([
        { name, data: 'x' },
        { name: 'ok.txt', data: 'y' },
      ]);
      expect(Object.keys(files)).not.toContain(name);
      expect(strFromU8(files['ok.txt'] as Uint8Array)).toBe('y');
      expect(told).toHaveLength(1);
      expect(told[0]).toMatch(
        /^Report attachment skipped: .* is not a usable, unused bundle file name$/,
      );
      expect(told[0]?.length).toBeLessThan(200); // the name is never told whole (64 characters at most)
    });

    // Round 20: the bound is on the ENCODED bytes. A string's characters were counted: 64 Mi characters of `é` are 128 MiB on the wire.
    describe('the 64 MiB bound is on UTF-8 bytes, exact (round 20)', () => {
      const MAX = 64 * 1024 * 1024;
      const members = (data: unknown) => {
        const onError = vi.fn();
        const request = createReportingRequest({ source: { type: 'crash' }, id: 'r1' });
        (request.report as unknown as { attachments: unknown[] }).attachments = [
          { name: 'big', data },
        ];
        const { typedFiles } = buildReportMembers(request.report, context({ onError }), []);
        const told = onError.mock.calls.map(([e]) => (e as Error).message);
        return { member: typedFiles.find((f) => f.name === 'big')?.data, told };
      };
      const tooBig = ['Report attachment "big" skipped: its data is over 67108864 bytes'];

      // Plain values compared (a matcher handed a 64 MiB string or array formats it on failure: out of memory).
      const sent = (data: string) => {
        const { member, told } = members(data);
        return { sent: member === data, told };
      };

      it('a string of exactly 64 MiB of UTF-8 (2-byte characters) is sent; one byte more is dropped, told', () => {
        const exact = 'é'.repeat(MAX / 2);
        expect(sent(exact)).toEqual({ sent: true, told: [] });
        expect(sent(`${exact}a`)).toEqual({ sent: false, told: tooBig });
      });

      it('a string of fewer than 64 Mi characters but more than 64 MiB of UTF-8 is dropped, told', () => {
        expect(sent('é'.repeat(MAX / 2 + 1))).toEqual({ sent: false, told: tooBig });
        expect(sent('€'.repeat(MAX / 3 + 1))).toEqual({ sent: false, told: tooBig });
      });

      it('an ASCII string of exactly 64 MiB is sent; one character more is dropped, told', () => {
        const exact = 'x'.repeat(MAX);
        expect(sent(exact)).toEqual({ sent: true, told: [] });
        expect(sent(`${exact}x`)).toEqual({ sent: false, told: tooBig });
      });

      it('binary data of exactly 64 MiB is sent as a copy; one byte more is dropped, told', () => {
        const exact = new Uint8Array(MAX);
        exact[MAX - 1] = 7;
        const { member, told } = members(exact);
        // Plain booleans: a matcher handed a 64 MiB array can format it (out of memory).
        expect(told).toEqual([]);
        expect(member === exact).toBe(false);
        expect(member instanceof Uint8Array && member.length === MAX).toBe(true);
        expect((member as Uint8Array)[MAX - 1]).toBe(7);
        const over = members(new ArrayBuffer(MAX + 1));
        expect(over.member === undefined).toBe(true);
        expect(over.told).toEqual(tooBig);
      });
    });

    it('a name of exactly 255 characters is kept', () => {
      const name = 'n'.repeat(255);
      const { files, told } = assembled([{ name, data: 'x' }]);
      expect(told).toEqual([]);
      expect(strFromU8(files[name] as Uint8Array)).toBe('x');
    });

    it('an entry whose data getter throws is dropped, told once', () => {
      const entry = Object.defineProperty({ name: 'g.dmp' }, 'data', {
        get: fail,
        enumerable: true,
      });
      const { files, told } = assembled([entry, { name: 'ok.txt', data: 'y' }]);
      expect(files['g.dmp']).toBeUndefined();
      expect(files['ok.txt']).toBeDefined();
      expect(told).toHaveLength(1);
    });
  });

  it('coexists with internal attachments, which keep their verbatim file name', () => {
    const request = createReportingRequest({
      source: { type: 'crash' },
      id: 'r1',
      attachments: [{ name: 'dump-1.dmp', data: new Uint8Array([1]) }],
      userAttachments: [{ name: 'a', data: 'x' }],
    });
    const z = unzip(assembleBundle(request, new Map(), context()).body);
    expect(z.names).toContain('dump-1.dmp');
    expect(z.manifest.files.filter((f: { type: string }) => f.type === 'attachment')).toHaveLength(
      2,
    );
  });

  it('applies the 3 x 3 MB limits and reports drops through context.onError', () => {
    const onError = vi.fn();
    const request = createReportingRequest({
      source: { type: 'code_upload' },
      id: 'r1',
      userAttachments: [
        { name: 'a', data: 'x' },
        { name: 'huge', data: new Uint8Array(3 * 1024 * 1024 + 1) },
        { name: 'b', data: 'x' },
        { name: 'c', data: 'x' },
        { name: 'd', data: 'x' },
      ],
    });
    const z = unzip(assembleBundle(request, new Map(), { ...context(), onError }).body);
    const names = z.manifest.files
      .filter((f: { type: string }) => f.type === 'attachment')
      .map((f: { name: string }) => f.name);
    expect(names).toEqual(['a', 'b', 'c']);
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it('drops silently when no onError is wired', () => {
    const request = createReportingRequest({
      source: { type: 'code_upload' },
      id: 'r1',
      userAttachments: [{ name: '', data: 'x' }],
    });
    const z = unzip(assembleBundle(request, new Map(), context()).body);
    expect(z.manifest.files).not.toContainEqual(expect.objectContaining({ type: 'attachment' }));
  });
});
