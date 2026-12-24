import { describe, expect, it, vi } from 'vitest';
import type { CrashJson } from './crash';
import {
  attributesSettled,
  carryAttributeDecision,
  createReportingRequest,
  describeNonRequest,
  generateReportId,
  hasDefaultSeverity,
  isReportId,
  MAX_REPORT_LIST,
  MAX_WITHHELD_ATTRIBUTE_KEY_LENGTH,
  MAX_WITHHELD_ATTRIBUTE_KEYS,
  neutralizeRequest,
  parseSeverityName,
  type ReportingTriggerType,
  readAttributeKeyList,
  removedAttributes,
  requestProblems,
  requestSkeleton,
  settleAttributes,
  thrownValueOf,
  unassemblableProblems,
  upgradeTargetOf,
  withheldAttributes,
  withholdAttributes,
} from './reporting';

// Round 18: `Array.isArray` throws on a revoked Proxy, `Object.getPrototypeOf` on a Proxy whose trap throws. Every predicate the report
// path judges a handler's request with answers instead.
describe('a revoked Proxy, or a throwing trap, judged as (part of) a request: never a throw', () => {
  const revoked = (target: object): object => {
    const revocable = Proxy.revocable(target, {});
    revocable.revoke();
    return revocable.proxy;
  };
  it('the request itself: it cannot be read', () => {
    expect(requestProblems(revoked({}))).toEqual(['it cannot be read']);
    expect(describeNonRequest(revoked({}))).toBe('it cannot be read');
    expect(describeNonRequest(revoked([]))).toBe('it cannot be read');
  });
  it('its labels: that field is not an array, the rest is judged as ever', () => {
    const request = createReportingRequest({ source: { type: 'error' } });
    (request.report as unknown as Record<string, unknown>).labels = revoked([]);
    expect(requestProblems(request)).toEqual(["its report's labels is not an array"]);
  });
  it('neutralizeRequest (detached) keeps an attachment whose prototype cannot be read as it is, and one revoked', () => {
    const skeleton = requestSkeleton(createReportingRequest({ source: { type: 'error' } }));
    const trap = new Proxy(
      {},
      {
        getPrototypeOf(): never {
          throw new Error('hostile trap');
        },
      },
    );
    const gone = revoked({});
    const request = createReportingRequest({ source: { type: 'error' }, summary: 's' });
    (request.report as unknown as Record<string, unknown>).userAttachments = [trap, gone];
    let neutral: ReturnType<typeof neutralizeRequest> | undefined;
    expect(() => {
      neutral = neutralizeRequest(request, skeleton, true);
    }).not.toThrow();
    // Not copies: what is not a plain entry is left as it is (the attachment checks at assembly tell it).
    expect(neutral?.report.userAttachments).toHaveLength(2);
    expect(neutral?.report.userAttachments?.[0]).toBe(trap);
    expect(neutral?.report.userAttachments?.[1]).toBe(gone);
  });
});

// What a `ReportHandler.before` returns, judged before anything reads it as a request.
describe('describeNonRequest: what a value that is not a reporting request is, in words', () => {
  const request = () =>
    createReportingRequest({
      source: { type: 'error', mechanism: 'uncaught' },
      summary: 's',
      description: 'd',
      email: 'e@x',
      crash: {
        exception_type: 'error',
        ndkCrash: false,
        handled: false,
        exception: { name: 'E', frames: [] },
      } as CrashJson,
      attachments: [],
      userAttachments: [],
    });
  const withReport = (field: string, value: unknown) => {
    const r = request();
    return { ...r, report: { ...r.report, [field]: value } };
  };

  it('a request, a copy and a frozen copy are requests', () => {
    const r = request();
    expect(describeNonRequest(r)).toBeUndefined();
    expect(describeNonRequest({ ...r, report: { ...r.report } })).toBeUndefined();
    expect(describeNonRequest(Object.freeze({ ...r }))).toBeUndefined();
    expect(
      describeNonRequest(createReportingRequest({ source: { type: 'shake' } })),
    ).toBeUndefined(); // optional fields absent
    // A request without a top-level id (as Electron's main forwarded a renderer's report before round 10) is still a request
    const { source, report } = request();
    expect(describeNonRequest({ source, report })).toBeUndefined();
  });

  it('names a value that is not an object by its type', () => {
    expect(describeNonRequest(undefined)).toBe('undefined');
    expect(describeNonRequest(null)).toBe('null');
    expect(describeNonRequest(false)).toBe('a boolean');
    expect(describeNonRequest(0)).toBe('a number');
    expect(describeNonRequest('x')).toBe('a string');
    expect(describeNonRequest(1n)).toBe('a bigint');
    expect(describeNonRequest(Symbol('s'))).toBe('a symbol');
    expect(describeNonRequest(() => 1)).toBe('a function');
    expect(describeNonRequest([])).toBe('an array');
    expect(describeNonRequest(Promise.resolve(request()))).toBe('a thenable');
    // biome-ignore lint/suspicious/noThenProperty: a non-Promise thenable is exactly what is tested
    expect(describeNonRequest({ then: () => undefined })).toBe('a thenable');
  });

  it.each([
    ['an empty object', {}, 'its source is not an object'],
    ['an id of the wrong type', { ...request(), id: 7 }, 'its id is not a string'],
    ['the report alone', request().report, 'its source is not an object'],
    ['no source', { id: 'i', report: request().report }, 'its source is not an object'],
    ['a source array', { ...request(), source: [] }, 'its source is not an object'],
    ['a source without a type', { ...request(), source: {} }, "its source's type is not a string"],
    ['a null report', { ...request(), report: null }, 'its report is not an object'],
    ['an array report', { ...request(), report: [] }, 'its report is not an object'],
    ['report id', withReport('id', 1), "its report's id is not a string"],
    ['report type', withReport('type', 1), "its report's type is not a string"],
    ['report severity', withReport('severity', null), "its report's severity is not a string"],
    ['labels', withReport('labels', 'x'), "its report's labels is not an array"],
    ['signatures', withReport('signatures', {}), "its report's signatures is not an array"],
    ['attributes array', withReport('attributes', []), "its report's attributes is not an object"],
    ['summary', withReport('summary', 5), "its report's summary is not a string"],
    ['description', withReport('description', {}), "its report's description is not a string"],
    ['email', withReport('email', 1), "its report's email is not a string"],
    ['crash', withReport('crash', 'x'), "its report's crash is not an object"],
    ['crash array', withReport('crash', []), "its report's crash is not an object"],
    ['attachments', withReport('attachments', {}), "its report's attachments is not an array"],
    [
      'userAttachments',
      withReport('userAttachments', 'x'),
      "its report's userAttachments is not an array",
    ],
  ])('%s: an object that is not a request, and why', (_, value, why) => {
    expect(describeNonRequest(value)).toBe(`an object that is not a request (${why})`);
  });

  it('a request whose fields cannot be read (a throwing getter) is not one, and reading it never throws', () => {
    const hostile = {
      ...request(),
      get report(): never {
        throw new Error('getter');
      },
    };
    expect(describeNonRequest(hostile)).toBe('an object that is not a request (it cannot be read)');
    expect(requestProblems(hostile)).toEqual(['it cannot be read']);
  });

  // JSON has null where JavaScript has undefined (an older renderer or marker writes `"description": null`): for an OPTIONAL field
  // null is absent, everywhere the definition is used, and every reader treats it so (assembly, the marker codec, the limiter).
  it.each([
    'id',
    'summary',
    'description',
    'email',
    'crash',
    'attachments',
    'userAttachments',
    'attributes',
  ])('null is absent for the optional %s', (field) => {
    const r = request();
    const value =
      field === 'id' ? { ...r, id: null } : { ...r, report: { ...r.report, [field]: null } };
    expect(requestProblems(value)).toEqual([]);
    expect(describeNonRequest(value)).toBeUndefined();
  });

  it('a report without attributes (a handler deleted them) has no problem: it sends none', () => {
    const r = request();
    const { attributes: _gone, ...report } = r.report;
    expect(requestProblems({ ...r, report })).toEqual([]);
  });

  it.each([
    'type',
    'severity',
    'id',
    'labels',
    'signatures',
  ])('null is NOT absent for the required report %s', (field) => {
    expect(requestProblems(withReport(field, null))).toHaveLength(1);
  });

  // The recovery marker is JSON: an inherited (or non-enumerable) field uploads live but is not in the marker, so a recovered report
  // would lose it. Every field the SDK reads must be the object's own, enumerable one.
  it.each([
    [
      'a request that inherits everything',
      () => Object.create(request()),
      'its id is inherited or hidden',
    ],
    [
      'a request whose source is inherited',
      () => {
        const r = request();
        return Object.assign(Object.create({ source: r.source }), { id: r.id, report: r.report });
      },
      'its source is inherited or hidden',
    ],
    [
      'a class instance whose report is a getter',
      () => {
        const r = request();
        class Wrapped {
          id = r.id;
          source = r.source;
          get report() {
            return r.report;
          }
        }
        return new Wrapped();
      },
      'its report is inherited or hidden',
    ],
    [
      'a non-enumerable report',
      () => {
        const r = request();
        return Object.defineProperty({ id: r.id, source: r.source }, 'report', { value: r.report });
      },
      'its report is inherited or hidden',
    ],
    [
      'an inherited source type',
      () => ({ ...request(), source: Object.create({ type: 'error' }) }),
      "its source's type is inherited or hidden",
    ],
    [
      'a report that inherits its fields',
      () => ({ ...request(), report: Object.create(request().report) }),
      "its report's id is inherited or hidden",
    ],
    [
      'an inherited optional field',
      () => {
        const r = request();
        const { summary, ...rest } = r.report;
        return { ...r, report: Object.assign(Object.create({ summary }), rest) };
      },
      "its report's summary is inherited or hidden",
    ],
  ])('%s: not a request', (_, value, why) => {
    expect(describeNonRequest(value())).toBe(`an object that is not a request (${why})`);
  });

  it('requestProblems lists every problem, in order; none for a request', () => {
    expect(requestProblems(request())).toEqual([]);
    const r = request();
    expect(
      requestProblems({ ...r, id: 1, report: { ...r.report, labels: 'x', email: 2, crash: 'c' } }),
    ).toEqual([
      'its id is not a string',
      "its report's labels is not an array",
      "its report's email is not a string",
      "its report's crash is not an object",
    ]);
    expect(requestProblems({ id: 'i', source: 's', report: 'r' })).toEqual([
      'its source is not an object',
      'its report is not an object',
    ]);
    expect(requestProblems(undefined)).toEqual(['undefined']);
    expect(requestProblems([])).toEqual(['an array']);
  });

  // Recovery's subset of the SAME definition: a problem assembly cannot build a contract-valid bundle from (it throws on it, or writes it
  // into request.json / crash.json), not one it ignores (the ids, the attributes) or drops with a diagnostic (the attachment lists).
  // Real assembly, per class, is in capture-recovery.test.ts.
  it.each([
    ['its id', { ...request(), id: 7 }, []],
    [
      'its id, inherited',
      Object.assign(Object.create({ id: 'i' }), {
        source: request().source,
        report: request().report,
      }),
      [],
    ],
    [
      'its source, inherited',
      Object.assign(Object.create({ source: request().source }), { report: request().report }),
      ['its source is inherited or hidden'],
    ],
    ['its source', { ...request(), source: 's' }, ['its source is not an object']],
    ["its source's type", { ...request(), source: {} }, ["its source's type is not a string"]],
    ['its report', { ...request(), report: [] }, ['its report is not an object']],
    ["its report's id", withReport('id', 1), []],
    // Sent as the nearest valid value, and told (round 11): assembly replaces a type or severity the contract does not declare.
    ["its report's type", withReport('type', 1), []],
    ["its report's severity", withReport('severity', 1), []],
    // Left out and told (round 13): a content field of the wrong type is never put back, and never loses the incident.
    ["its report's labels", withReport('labels', 'x'), []],
    ["its report's signatures", withReport('signatures', null), []],
    ["its report's attributes", withReport('attributes', 'x'), []],
    ["its report's summary", withReport('summary', 1), []],
    ["its report's description", withReport('description', {}), []],
    ["its report's email", withReport('email', 1), []],
    ["its report's crash", withReport('crash', 1), []],
    ["its report's attachments", withReport('attachments', 's'), []],
    ["its report's userAttachments", withReport('userAttachments', {}), []],
    // Review on #346: assembly reads a too-long list's length ONCE and sends none of it, told: the incident is still recovered.
    [
      "its report's labels, too long",
      withReport(
        'labels',
        Array.from({ length: MAX_REPORT_LIST + 1 }, () => 'x'),
      ),
      [],
    ],
    [
      "its report's userAttachments, too long",
      withReport(
        'userAttachments',
        Array.from({ length: MAX_REPORT_LIST + 1 }, () => ({})),
      ),
      [],
    ],
    ['a value that is not an object', 5, ['a number']],
  ])('unassemblableProblems: %s', (_, value, expected) => {
    expect(unassemblableProblems(value)).toEqual(expected);
    // always a subset of the full list, in its order
    const all = requestProblems(value);
    expect(all.filter((p) => expected.includes(p))).toEqual(expected);
  });

  it('unassemblableProblems: an unreadable request cannot be assembled', () => {
    const hostile = {
      ...request(),
      get report(): never {
        throw new Error('getter');
      },
    };
    expect(unassemblableProblems(hostile)).toEqual(['it cannot be read']);
  });

  it('unassemblableProblems keeps the order of the full list', () => {
    const r = request();
    expect(
      unassemblableProblems({
        ...r,
        id: 1,
        source: {},
        report: { ...r.report, labels: 'x', attributes: 1, email: 2, crash: 'c' },
      }),
    ).toEqual(["its source's type is not a string"]);
    expect(unassemblableProblems({ id: 1, report: 5 })).toEqual([
      'its source is not an object',
      'its report is not an object',
    ]);
  });

  it('given the problems a request ARRIVED with, names only a problem it did not have', () => {
    const r = request();
    const arrived = requestProblems({ ...r, report: { ...r.report, email: 5 } });
    expect(arrived).toEqual(["its report's email is not a string"]);
    // the same problem (a forwarded report sent as it arrived) is not named; a new one is, whatever its place in the order
    expect(
      describeNonRequest({ ...r, report: { ...r.report, email: 5 } }, arrived),
    ).toBeUndefined();
    expect(
      describeNonRequest({ ...r, report: { ...r.report, email: 5, labels: 'x' } }, arrived),
    ).toBe("an object that is not a request (its report's labels is not an array)");
    expect(
      describeNonRequest({ ...r, report: { ...r.report, email: 5, crash: 'x' } }, arrived),
    ).toBe("an object that is not a request (its report's crash is not an object)");
    expect(describeNonRequest(null, arrived)).toBe('null');
  });
});

// Markers and the durable queue name FILES by a request id: what is not a plain token is never used as one.
describe('isReportId / generateReportId', () => {
  it('a report id is a plain token: letters, digits, `_`, `-` and inner dots, at most 128 characters', () => {
    for (const id of ['a', 'r1', 'mfx0-k3j9a8b2', 'A_b-C.d', 'x'.repeat(128), generateReportId()]) {
      expect(isReportId(id)).toBe(true);
    }
    for (const id of [
      undefined,
      null,
      7,
      {},
      '',
      '.',
      '..',
      '.hidden',
      '../x',
      'a/b',
      'a\\b',
      'a b',
      'a\nb',
      'a:b',
      'x'.repeat(129),
    ]) {
      expect(isReportId(id)).toBe(false);
    }
  });

  it('generates a fresh id each time, in the shape createReportingRequest gives', () => {
    const ids = new Set(Array.from({ length: 50 }, () => generateReportId()));
    expect(ids.size).toBe(50);
    for (const id of ids) expect(id).toMatch(/^[0-9a-z]+-[0-9a-f]{32}$/);
    expect(createReportingRequest({ source: { type: 'shake' } }).id).toMatch(
      /^[0-9a-z]+-[0-9a-f]{32}$/,
    );
  });

  // #708: the id is the collector's dedup key, so a collision silently drops a DIFFERENT report. It carries 128 bits from Web Crypto.
  describe('entropy source', () => {
    const withCrypto = <T>(webCrypto: unknown, run: () => T): T => {
      const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
      Object.defineProperty(globalThis, 'crypto', { value: webCrypto, configurable: true });
      try {
        return run();
      } finally {
        if (original) Object.defineProperty(globalThis, 'crypto', original);
        else delete (globalThis as { crypto?: unknown }).crypto;
      }
    };

    it('takes 16 random bytes from crypto.getRandomValues, as lowercase hex after the timestamp', () => {
      const requested: number[] = [];
      const id = withCrypto(
        {
          getRandomValues(bytes: Uint8Array) {
            requested.push(bytes.length);
            bytes.forEach((_, i) => {
              bytes[i] = i * 16 + 10;
            });
            return bytes;
          },
        },
        () => generateReportId(),
      );
      expect(requested).toEqual([16]);
      expect(id.split('-')[1]).toBe('0a1a2a3a4a5a6a7a8a9aaabacadaeafa');
      expect(isReportId(id)).toBe(true);
      expect(id).toMatch(/^[A-Za-z0-9_-][A-Za-z0-9-]{0,63}$/); // spec charset and length; never a `.`
    });

    it('does not read Math.random when crypto answers', () => {
      const random = vi.spyOn(Math, 'random');
      try {
        withCrypto({ getRandomValues: (b: Uint8Array) => b }, () => generateReportId());
        expect(random).not.toHaveBeenCalled();
      } finally {
        random.mockRestore();
      }
    });

    it('falls back to the timestamp + Math.random scheme when there is no crypto, or it throws', () => {
      for (const broken of [
        undefined,
        {},
        {
          getRandomValues: () => {
            throw new Error('no entropy');
          },
        },
      ]) {
        const id = withCrypto(broken, () => generateReportId());
        expect(id).toMatch(/^[0-9a-z]+-[0-9a-z]{1,8}$/);
        expect(isReportId(id)).toBe(true);
      }
    });
  });
});

describe('createReportingRequest', () => {
  it('carries the source and uses a given id for both request and report', () => {
    const req = createReportingRequest({ source: { type: 'crash', origin: 'onerror' }, id: 'r1' });
    expect(req.id).toBe('r1');
    expect(req.report.id).toBe('r1');
    expect(req.source).toEqual({ type: 'crash', origin: 'onerror' });
  });

  it('threads a crash object onto the report, and omits it when absent', () => {
    const crash: CrashJson = {
      exception_type: 'error',
      ndkCrash: false,
      handled: false,
      exception: { name: 'E', frames: [] },
    };
    const withCrash = createReportingRequest({ source: { type: 'error' }, id: 'x', crash });
    expect(withCrash.report.crash).toBe(crash);
    const without = createReportingRequest({ source: { type: 'code_upload' }, id: 'y' });
    expect('crash' in without.report).toBe(false);
  });

  it('copies an attachment list of up to MAX_REPORT_LIST entries; a longer one is left out, told (round 17: never kept as it is)', () => {
    const entry = { name: 'a', data: 'x' };
    const within = Array.from({ length: MAX_REPORT_LIST }, () => entry);
    const copied = createReportingRequest({
      source: { type: 'code_upload' },
      userAttachments: within,
    });
    expect(copied.report.userAttachments).not.toBe(within);
    expect(copied.report.userAttachments).toEqual(within);
    const over = Array.from({ length: MAX_REPORT_LIST + 1 }, () => entry);
    const told: string[] = [];
    const left = createReportingRequest(
      { source: { type: 'code_upload' }, userAttachments: over },
      undefined,
      (error) => told.push(error.message),
    );
    expect('userAttachments' in left.report).toBe(false);
    expect(told).toEqual([
      'Report lists left out (userAttachments is longer than 1000 entries): the report was sent without them',
    ]);
  });

  it('generates an id when none is given', () => {
    const generateId = vi.fn(() => 'gen-1');
    const req = createReportingRequest({ source: { type: 'shake' } }, generateId);
    expect(generateId).toHaveBeenCalledTimes(1);
    expect(req.id).toBe('gen-1');
    expect(req.report.id).toBe('gen-1');
  });

  it('uses the built-in id generator when none is injected (unique non-empty ids)', () => {
    const a = createReportingRequest({ source: { type: 'shake' } });
    const b = createReportingRequest({ source: { type: 'shake' } });
    expect(a.id).toMatch(/.+/);
    expect(a.report.id).toBe(a.id);
    expect(a.id).not.toBe(b.id);
  });

  it.each<[ReportingTriggerType, string]>([
    ['crash', 'crash'],
    ['error', 'error'],
    ['assert', 'error'],
    ['shake', 'bug'],
    ['code_upload', 'bug'],
    ['unknown', 'bug'],
  ])('derives the issue type from source %s -> %s', (trigger, expected) => {
    const req = createReportingRequest({ source: { type: trigger }, id: 'x' });
    expect(req.report.type).toBe(expected);
  });

  it('lets an explicit type override the derived one', () => {
    const req = createReportingRequest({ source: { type: 'crash' }, type: 'bug', id: 'x' });
    expect(req.report.type).toBe('bug');
  });

  it.each<[ReportingTriggerType, string]>([
    ['crash', 'blocker'],
    ['error', 'high'],
    ['shake', 'high'],
  ])('derives severity from the type for source %s -> %s', (trigger, expected) => {
    expect(createReportingRequest({ source: { type: trigger }, id: 'x' }).report.severity).toBe(
      expected,
    );
  });

  it('lets an explicit severity override the derived one', () => {
    const req = createReportingRequest({ source: { type: 'crash' }, severity: 'medium', id: 'x' });
    expect(req.report.severity).toBe('medium');
  });

  it('marks a report whose severity was derived (not given) so a configured default can replace it', () => {
    const derived = createReportingRequest({ source: { type: 'crash' }, id: 'x' });
    const explicit = createReportingRequest({
      source: { type: 'crash' },
      severity: 'blocker',
      id: 'y',
    });
    expect(hasDefaultSeverity(derived.report)).toBe(true);
    expect(hasDefaultSeverity(explicit.report)).toBe(false);
  });

  it('passes through summary, description, email, labels and signatures', () => {
    const req = createReportingRequest({
      source: { type: 'code_upload' },
      id: 'x',
      summary: 'Boom',
      description: 'detail',
      email: 'a@b.c',
      labels: ['p1'],
      signatures: ['sig'],
    });
    expect(req.report).toMatchObject({
      summary: 'Boom',
      description: 'detail',
      email: 'a@b.c',
      labels: ['p1'],
      signatures: ['sig'],
    });
  });

  it('defaults labels, signatures and attributes to empty, omitting absent optionals', () => {
    const req = createReportingRequest({ source: { type: 'code_upload' }, id: 'x' });
    expect(req.report.labels).toEqual([]);
    expect(req.report.signatures).toEqual([]);
    expect(req.report.attributes).toEqual({});
    expect(req.report.summary).toBeUndefined();
    expect('summary' in req.report).toBe(false);
  });

  it('carries the capture mechanism on the source when provided', () => {
    const req = createReportingRequest({
      source: { type: 'crash', mechanism: 'uncaught' },
      id: 'x',
    });
    expect(req.source.mechanism).toBe('uncaught');
  });

  it('leaves the mechanism undefined when the source does not provide one', () => {
    const req = createReportingRequest({ source: { type: 'shake' }, id: 'x' });
    expect(req.source.mechanism).toBeUndefined();
  });
});

describe('parseSeverityName', () => {
  it.each(['verylow', 'low', 'medium', 'high', 'critical', 'blocker'])('accepts %s', (name) => {
    expect(parseSeverityName(name)).toBe(name);
  });

  it('forgives case and surrounding space', () => {
    expect(parseSeverityName(' Critical ')).toBe('critical');
  });

  it.each(['urgent', '', 3, undefined, null])('rejects %j', (value) => {
    expect(parseSeverityName(value)).toBeUndefined();
  });
});

// A `ReportHandler.before` FAILS OPEN (owner decision 2026-12-06, Android-canonical), and since round 13 nothing it broke is restored:
// what is sent is built only from what it produced (the skeleton gives structural strings, never content).
describe('requestSkeleton / neutralizeRequest: what a broken `before` result is sent as, never with content the handler changed', () => {
  const crash = {
    exception_type: 'error',
    ndkCrash: false,
    handled: false,
    exception: { name: 'E', reason: 'SECRET', frames: [{ trace: 'at SECRETHandler', user: true }] },
  } as unknown as CrashJson;
  const request = () =>
    createReportingRequest({
      source: { type: 'error', mechanism: 'uncaught', origin: 'SECRET-origin' },
      summary: 'SECRET summary',
      description: 'SECRET description',
      email: 'SECRET@example.com',
      labels: ['SECRET-label'],
      signatures: ['SECRET-sig'],
      crash,
      attachments: [{ name: 'a.txt', data: 'SECRET' }],
      userAttachments: [],
    });
  type W = Record<string, unknown> & {
    report: Record<string, unknown>;
    source: Record<string, unknown>;
  };
  const writable = (r: unknown): W => r as W;
  const leaks = (value: unknown): boolean => JSON.stringify(value).includes('SECRET');
  /**
   * The MINIMAL crash (round 17): `handled` and an exception named `Error`. Never the original's names or frames: a handler that scrubbed
   * them in place and then broke the crash got them back (round 14 to 16 sent the content-stripped original). Its one frame is a
   * CONSTANT marker (round 18, owner decision): the worker signs it, so every such report of an app groups into one issue.
   */
  const minimal = {
    exception_type: 'error',
    ndkCrash: false,
    handled: false,
    exception: {
      name: 'Error',
      frames: [
        {
          trace: 'at <unusable crash> (<unknown>)',
          user: true,
          data: { member: '<unusable crash>' },
        },
      ],
    },
  };

  // Round 18 (a surviving mutant): the minimal crash keeps the original's `handled`, whichever it is.
  it.each([true, false])('the minimal crash keeps `handled: %s` of the original', (handled) => {
    const r = request();
    writable(r).report.crash = { ...crash, handled };
    expect(requestSkeleton(r).crash).toEqual({ ...minimal, handled });
  });

  it('requestSkeleton keeps only the structural strings and a minimal crash, which carry no user content', () => {
    const r = request();
    const skeleton = requestSkeleton(r);
    expect(skeleton).toEqual({
      id: r.id,
      source: { type: 'error', mechanism: 'uncaught' },
      report: { id: r.report.id, type: 'error', severity: r.report.severity },
      crash: minimal,
    });
    expect(leaks(skeleton)).toBe(false);
    // An in-place edit after it does not reach it.
    writable(r).report.type = 'bug';
    expect(skeleton.report.type).toBe('error');
  });

  it('requestSkeleton leaves out what is not a string, and never throws on what cannot be read', () => {
    const w = writable(request());
    w.id = 5;
    w.source.mechanism = 7;
    w.report.severity = {};
    const skeleton = requestSkeleton(w as never);
    expect(skeleton).toEqual({
      source: { type: 'error' },
      report: { id: writable(w).report.id, type: 'error' },
      crash: minimal,
    });
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('hostile');
        },
      },
    );
    expect(requestSkeleton(hostile as never)).toEqual({ source: {}, report: {} });
  });

  it('a field that fails its check is LEFT OUT or emptied, never restored: a broken summary sends none, a broken crash a minimal one', () => {
    const r = request();
    const skeleton = requestSkeleton(r);
    const w = writable(r);
    w.report.summary = 0; // a scrubber that "cleared" it with a number
    w.report.crash = '[REDACTED]'; // or a string
    w.report.description = 'scrubbed'; // a valid edit: kept
    w.report.labels = null;
    delete w.report.signatures;
    w.report.attributes = 'x';
    w.report.email = false;
    w.report.attachments = 'x';
    w.report.custom = 'kept'; // a field the SDK does not read: kept as it is
    const sent = writable(neutralizeRequest(r, skeleton));
    expect(sent).not.toBe(r);
    expect(sent.report).not.toBe(r.report);
    expect('summary' in sent.report).toBe(false);
    // No usable crash left by the handler sends a MINIMAL one (round 17): never the original's names or frames.
    expect(sent.report.crash).toEqual(minimal);
    expect(leaks(sent.report.crash)).toBe(false);
    expect('email' in sent.report).toBe(false);
    expect('attachments' in sent.report).toBe(false);
    expect(sent.report.description).toBe('scrubbed');
    expect(sent.report.labels).toEqual([]);
    expect(sent.report.signatures).toEqual([]);
    expect(sent.report.attributes).toEqual({});
    expect(sent.report.custom).toBe('kept');
    expect(requestProblems(sent)).toEqual([]);
    // The handler's own source (its origin included) is its own: kept.
    expect(sent.source).toBe(r.source);
  });

  it('only the structural fields come from the skeleton: id, type, severity, the source type and mechanism', () => {
    const r = request();
    const skeleton = requestSkeleton(r);
    const w = writable(r) as Record<string, unknown>;
    const { id } = r;
    const reportId = r.report.id;
    w.id = 7;
    w.source = { origin: 'edited' }; // no type
    const report = writable(r).report;
    delete report.type;
    report.severity = 3;
    report.id = null;
    const sent = writable(neutralizeRequest(r, skeleton));
    expect(sent.id).toBe(id);
    expect(sent.source).toEqual({ type: 'error', mechanism: 'uncaught' }); // never the origin
    expect(sent.report.type).toBe('error');
    expect(sent.report.severity).toBe(skeleton.report.severity);
    expect(sent.report.id).toBe(reportId);
    expect(requestProblems(sent)).toEqual([]);
  });

  it('a COPY without a report gets a minimal one from the skeleton: no content of the original', () => {
    const r = request();
    const skeleton = requestSkeleton(r);
    const sent = writable(neutralizeRequest({ source: r.source, summary: 'x' }, skeleton));
    expect(sent.report).toEqual({
      id: r.report.id,
      type: 'error',
      severity: r.report.severity,
      labels: [],
      signatures: [],
      attributes: {},
      crash: minimal,
    });
    expect(requestProblems(sent)).toEqual([]);
    // Nothing at all to read: the skeleton alone.
    const bare = writable(neutralizeRequest(undefined, skeleton));
    expect(bare.source).toEqual({ type: 'error', mechanism: 'uncaught' });
    expect(bare.id).toBe(r.id);
    expect(leaks(bare)).toBe(false);
  });

  it('a request with no top-level id, before or after (a forwarded renderer report), gets none', () => {
    const { source, report } = request();
    const r = { source, report };
    const skeleton = requestSkeleton(r as never);
    writable(r).report.labels = 'x';
    const sent = neutralizeRequest(r, skeleton);
    expect(Object.keys(sent).sort()).toEqual(['report', 'source']);
  });

  it('a hidden or inherited field is not the result’s own: left out (a structural one from the skeleton)', () => {
    const r = request();
    const skeleton = requestSkeleton(r);
    const w = writable(r);
    Object.defineProperty(w.report, 'type', { value: 'bug', enumerable: false });
    Object.defineProperty(w.report, 'summary', { value: 'hidden', enumerable: false });
    const sent = writable(neutralizeRequest(r, skeleton));
    expect(sent.report.type).toBe('error');
    expect('summary' in sent.report).toBe(false);
  });

  it('what cannot be read is left out, never a throw', () => {
    const r = request();
    const skeleton = requestSkeleton(r);
    const unreadable = new Proxy(
      {},
      {
        get() {
          throw new Error('hostile');
        },
        ownKeys() {
          throw new Error('hostile');
        },
      },
    );
    const sent = writable(neutralizeRequest({ source: r.source, report: unreadable }, skeleton));
    expect(requestProblems(sent)).toEqual([]);
    expect(leaks(sent.report)).toBe(false);
  });

  it('DETACHED: later edits to the handler’s object (an async `before` after its first await) do not reach the result', () => {
    const r = request();
    const skeleton = requestSkeleton(r);
    const w = writable(r);
    w.report.summary = '[R]';
    const sent = writable(neutralizeRequest(r, skeleton, true));
    (w.report.labels as unknown[]).push(5);
    (w.report.crash as { exception: { reason: string } }).exception.reason = 'later';
    w.report.attributes = { late: true };
    (w.source as Record<string, unknown>).type = 5;
    expect(sent.report.labels).toEqual(['SECRET-label']);
    expect((sent.report.crash as { exception: { reason: string } }).exception.reason).toBe(
      'SECRET',
    );
    expect(sent.report.attributes).toEqual({});
    expect(sent.source.type).toBe('error');
    expect(sent.report.summary).toBe('[R]');
    // A crash the handler left that cannot be serialised (a cycle) is never shared, and never replaced by the original (round 16: that
    // put back frames the handler had scrubbed): it is stripped from what the HANDLER left, as `after` is at assembly. With no
    // exception of its own, none is sent.
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    w.report.crash = cyclic;
    expect('crash' in writable(neutralizeRequest(r, skeleton, true)).report).toBe(false);
    expect('crash' in writable(neutralizeRequest(r, skeleton)).report).toBe(false);
    // One with an exception of its own: ITS names and frames (never its reason nor anything else).
    const named: Record<string, unknown> = {
      handled: true,
      exception: { name: 'HandlerName', reason: 'SECRET', frames: [{ trace: 'at scrubbed' }] },
    };
    named.self = named;
    w.report.crash = named;
    const own = {
      exception_type: 'error',
      ndkCrash: false,
      handled: true,
      exception: { name: 'HandlerName', frames: [{ trace: 'at scrubbed', user: false }] },
    };
    expect(writable(neutralizeRequest(r, skeleton)).report.crash).toStrictEqual(own);
    expect(writable(neutralizeRequest(r, skeleton, true)).report.crash).toStrictEqual(own);
    // Over the JSON budget (a large context the handler attached) is the same: the handler's crash, stripped.
    w.report.crash = {
      exception: { name: 'Big', frames: [] },
      context: Array.from({ length: 30_000 }, () => 0),
    };
    expect((writable(neutralizeRequest(r, skeleton)).report.crash as typeof own).exception).toEqual(
      {
        name: 'Big',
        frames: [],
      },
    );
    // A crash that serialises but has no exception object sends the minimal crash, never the original (round 17).
    w.report.crash = { note: 'no exception' };
    expect(writable(neutralizeRequest(r, skeleton)).report.crash).toEqual(minimal);
  });

  it('DETACHED deeply: an edit inside an attachment entry or its bytes after the result was made does not reach it', () => {
    const r = request();
    const skeleton = requestSkeleton(r);
    const w = writable(r);
    const bytes = new Uint8Array([1, 2, 3]);
    w.report.userAttachments = [{ name: 'u', data: bytes, meta: { note: 'n' } }];
    const sent = writable(neutralizeRequest(r, skeleton, true));
    const [attachment] = w.report.attachments as { data: string }[];
    const [entry] = w.report.userAttachments as { name: string; meta: { note: string } }[];
    (attachment as { data: string }).data = 'LATE-ATT';
    (entry as { name: string }).name = 'LATE';
    (entry as { meta: { note: string } }).meta.note = 'LATE';
    bytes.fill(9);
    expect(sent.report.attachments).toEqual([{ name: 'a.txt', data: 'SECRET' }]);
    expect(sent.report.userAttachments).toEqual([
      { name: 'u', data: new Uint8Array([1, 2, 3]), meta: { note: 'n' } },
    ]);
  });

  it('DETACHED: an entry that cannot be copied is left as it is; a nested value that cannot be serialised or read is left out, never a throw', () => {
    const r = request();
    const skeleton = requestSkeleton(r);
    const w = writable(r);
    const cyclic: Record<string, unknown> = { k: 1 };
    cyclic.self = cyclic;
    const date = new Date(0);
    const hostile = Object.defineProperty({ name: 'u', data: 'd', cyclic, when: date }, 'getter', {
      enumerable: true,
      get: () => {
        throw new Error('getter');
      },
    });
    // A class instance is not a plain entry (round 15, R13): left as it is, the SAME object, not copied field by field.
    class Upload {
      name = 'c';
      data = 'cd';
    }
    const instance = new Upload();
    w.report.userAttachments = [hostile, 'odd', null, instance];
    const sent = writable(neutralizeRequest(r, skeleton, true));
    // Strict (round 15, R8): `toEqual` ignores a key whose value is undefined, so a left-out field kept as `cyclic: undefined` passed.
    expect(sent.report.userAttachments).toStrictEqual([
      { name: 'u', data: 'd', when: date },
      'odd',
      null,
      instance,
    ]);
    const entries = sent.report.userAttachments as unknown[];
    expect(Object.keys(entries[0] as object)).toEqual(['name', 'data', 'when']);
    expect(entries[3]).toBe(instance);
  });

  it('a crash the handler REMOVED (deleted, undefined, null) stays removed: nothing is put back, not even stripped', () => {
    for (const remove of [
      (report: Record<string, unknown>) => delete report.crash,
      (report: Record<string, unknown>) => {
        report.crash = undefined;
      },
      (report: Record<string, unknown>) => {
        report.crash = null;
      },
    ]) {
      const r = request();
      const skeleton = requestSkeleton(r);
      const w = writable(r);
      remove(w.report);
      w.report.labels = 5; // something broken, so the request is neutralized
      expect(writable(neutralizeRequest(r, skeleton)).report.crash ?? null).toBeNull(); // null is absent
    }
  });

  it('a crash that cannot be serialised is a problem of its own', () => {
    const r = request();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    writable(r).report.crash = cyclic;
    expect(requestProblems(r)).toEqual(["its report's crash cannot be serialised"]);
    writable(r).report.crash = { big: BigInt(1) };
    expect(requestProblems(r)).toEqual(["its report's crash cannot be serialised"]);
    writable(r).report.crash = '[R]';
    expect(requestProblems(r)).toEqual(["its report's crash is not an object"]);
    // What crash.json cannot be written from: a JavaScript crash with no exception object. A native crash needs none.
    for (const crash of [{}, new Map(), { exception: '[R]' }, { exception_type: 'error' }]) {
      writable(r).report.crash = crash;
      expect(requestProblems(r)).toEqual(["its report's crash has no exception object"]);
    }
    for (const crash of [
      { exception_type: 'native', minidumpFile: 'a.dmp' },
      { ndkCrash: true },
      { exception: {} },
    ]) {
      writable(r).report.crash = crash;
      expect(requestProblems(r)).toEqual([]);
    }
  });

  it('a crash with no exception object is replaced by the minimal crash, like any broken one', () => {
    const r = request();
    const skeleton = requestSkeleton(r);
    writable(r).report.crash = {};
    expect(writable(neutralizeRequest(r, skeleton)).report.crash).toEqual(minimal);
  });
});

describe('upgradeTargetOf', () => {
  it('returns the report an upgrade-only request stands for, kept off the request itself', () => {
    const earlier = createReportingRequest({ source: { type: 'error' } });
    const request = createReportingRequest({ source: { type: 'crash' }, upgradeOf: earlier });
    expect(upgradeTargetOf(request)).toBe(earlier);
    expect('upgradeOf' in request).toBe(false);
    expect(Object.values(request)).not.toContain(earlier);
  });

  it('is undefined for an ordinary request', () => {
    expect(upgradeTargetOf(createReportingRequest({ source: { type: 'crash' } }))).toBeUndefined();
  });
});

describe('thrownValueOf', () => {
  it('returns the value a request was created from, kept off the request itself', () => {
    const error = new Error('thrown');
    const request = createReportingRequest({ source: { type: 'crash' }, thrown: error });
    expect(thrownValueOf(request)).toBe(error);
    expect('thrown' in request).toBe(false);
    expect(Object.values(request)).not.toContain(error);
    expect('thrown' in request.report).toBe(false);
    expect(Object.values(request.report)).not.toContain(error);
  });

  it('is undefined for a request created without one, and for a copy of a request', () => {
    const request = createReportingRequest({ source: { type: 'crash' }, thrown: new Error('x') });
    expect(thrownValueOf(createReportingRequest({ source: { type: 'crash' } }))).toBeUndefined();
    expect(thrownValueOf({ ...request })).toBeUndefined();
  });

  it('keeps a primitive thrown value too', () => {
    const request = createReportingRequest({ source: { type: 'crash' }, thrown: 'boom' });
    expect(thrownValueOf(request)).toBe('boom');
  });
});

describe('the attribute decision a request carries (handlers saw the global attributes)', () => {
  const request = () => createReportingRequest({ source: { type: 'error' }, summary: 's' });

  it('a request with no decision: not settled, nothing withheld, nothing removed', () => {
    const r = request();
    expect(attributesSettled(r)).toBe(false);
    expect(withheldAttributes(r)).toEqual([]);
    expect(removedAttributes(r)).toEqual([]);
  });

  it('removed = shown and no longer present; present, empty-shown and unreadable ones claim nothing', () => {
    const r = request();
    r.report.attributes.a = 1;
    r.report.attributes.b = 2;
    settleAttributes(r, ['a', 'b', 'c']);
    expect(removedAttributes(r)).toEqual(['c']);
    delete r.report.attributes.a;
    expect(removedAttributes(r)).toEqual(['a', 'c']);
    (r.report as unknown as Record<string, unknown>).attributes = undefined;
    expect(removedAttributes(r)).toEqual(['a', 'b', 'c']);
    (r.report as unknown as Record<string, unknown>).attributes = ['list'];
    expect(removedAttributes(r)).toEqual(['a', 'b', 'c']);
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    (r.report as unknown as Record<string, unknown>).attributes = proxy;
    expect(removedAttributes(r)).toEqual(['a', 'b', 'c']); // unreadable: nothing is present
    const empty = request();
    settleAttributes(empty, []);
    expect(removedAttributes(empty)).toEqual([]);
  });

  it('a list or a string for the attributes has no names (an index key such as `0` is not an attribute), an undefined value is a removal', () => {
    const r = request();
    settleAttributes(r, ['0', 'a', 'u', 'b']);
    r.report.attributes.a = 1;
    r.report.attributes.u = undefined as never; // locally `undefined` means left out; JSON drops it
    r.report.attributes.b = null as never;
    expect(removedAttributes(r)).toEqual(['0', 'u']);
    (r.report as unknown as Record<string, unknown>).attributes = ['x'];
    expect(removedAttributes(r)).toEqual(['0', 'a', 'u', 'b']);
    (r.report as unknown as Record<string, unknown>).attributes = '123';
    expect(removedAttributes(r)).toEqual(['0', 'a', 'u', 'b']);
    const getter = request();
    settleAttributes(getter, ['g']);
    Object.defineProperty(getter.report.attributes, 'g', {
      enumerable: true,
      get() {
        throw new Error('getter');
      },
    });
    expect(removedAttributes(getter)).toEqual(['g']); // unreadable: none present, as the wire has none
  });

  it('judged on `sent` (the encoded request): values the encoding drops count as removed, a readable copy is trusted over the live object', () => {
    const r = request();
    r.report.attributes.keep = 'k';
    r.report.attributes.big = BigInt(1) as never;
    settleAttributes(r, ['keep', 'big']);
    expect(removedAttributes(r)).toEqual([]); // live: both present
    const sent = request();
    sent.report.attributes.keep = 'k'; // what the JSON encoding left of them
    expect(removedAttributes(r, sent)).toEqual(['big']);
    const hostile = request();
    Object.defineProperty(hostile.report, 'attributes', {
      get() {
        throw new Error('getter');
      },
    });
    expect(removedAttributes(r, hostile)).toEqual(['keep', 'big']);
  });

  it('the removed list is bounded: a key over the length limit is left out, the list stops at the count limit', () => {
    const r = request();
    const keys = Array.from({ length: MAX_WITHHELD_ATTRIBUTE_KEYS + 50 }, (_, i) => `k${i}`);
    settleAttributes(r, [...keys, 'x'.repeat(MAX_WITHHELD_ATTRIBUTE_KEY_LENGTH + 1)]);
    const removed = removedAttributes(r);
    expect(removed).toHaveLength(MAX_WITHHELD_ATTRIBUTE_KEYS);
    expect(removed[0]).toBe('k0');
    const long = request();
    settleAttributes(long, [
      'x'.repeat(MAX_WITHHELD_ATTRIBUTE_KEY_LENGTH + 1),
      'y'.repeat(MAX_WITHHELD_ATTRIBUTE_KEY_LENGTH),
    ]);
    expect(removedAttributes(long)).toEqual(['y'.repeat(MAX_WITHHELD_ATTRIBUTE_KEY_LENGTH)]);
  });

  it('readAttributeKeyList accepts a bounded list of strings and ignores anything else', () => {
    expect(readAttributeKeyList(['a', 'b'])).toEqual(['a', 'b']);
    expect(readAttributeKeyList([])).toEqual([]);
    for (const bad of [
      undefined,
      null,
      'a',
      { 0: 'a', length: 1 },
      [1],
      ['a', null],
      Array.from({ length: MAX_WITHHELD_ATTRIBUTE_KEYS + 1 }, () => 'k'),
      ['x'.repeat(MAX_WITHHELD_ATTRIBUTE_KEY_LENGTH + 1)],
    ]) {
      expect(readAttributeKeyList(bad)).toBeUndefined();
    }
    expect(readAttributeKeyList(['x'.repeat(MAX_WITHHELD_ATTRIBUTE_KEY_LENGTH)])).toEqual([
      'x'.repeat(MAX_WITHHELD_ATTRIBUTE_KEY_LENGTH),
    ]); // exactly the limit is accepted
    expect(
      readAttributeKeyList(Array.from({ length: MAX_WITHHELD_ATTRIBUTE_KEYS }, () => 'k')),
    ).toHaveLength(MAX_WITHHELD_ATTRIBUTE_KEYS);
  });

  it('withholding keeps the settled mark and the shown keys, and settling keeps what was withheld', () => {
    const r = request();
    withholdAttributes(r, ['w']);
    expect(attributesSettled(r)).toBe(false);
    settleAttributes(r, ['a']);
    expect(withheldAttributes(r)).toEqual(['w']);
    withholdAttributes(r, ['v']);
    expect(attributesSettled(r)).toBe(true);
    expect(withheldAttributes(r)).toEqual(['v']);
    r.report.attributes.z = 1;
    expect(removedAttributes(r)).toEqual(['a']);
  });

  it('a copy carries the whole decision; carrying from an undecided request changes nothing', () => {
    const from = request();
    settleAttributes(from, ['a']);
    withholdAttributes(from, ['w']);
    const to = request();
    carryAttributeDecision(from, to);
    expect(attributesSettled(to)).toBe(true);
    expect(withheldAttributes(to)).toEqual(['w']);
    expect(removedAttributes(to)).toEqual(['a']);
    const other = request();
    carryAttributeDecision(request(), other);
    expect(attributesSettled(other)).toBe(false);
  });
});
