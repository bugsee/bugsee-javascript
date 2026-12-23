import { FRAMEWORK_REPORT_MECHANISMS, type Mechanism } from '@bugsee/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { Clock } from './clock';
import type { CrashJson, NativeCrashJson } from './crash';
import {
  carryFloodNote,
  createDetectedReportLimiter,
  DETECTED_REPORT_LIMIT_DEFAULTS,
  type DetectedReportAdmission,
  type DetectedReportLimiter,
  detectedReportSignature,
  exemptFromFloodControl,
  FLOOD_CONTROLLED_MECHANISMS,
  floodControlExemption,
  floodNoteCount,
  hash53,
  inheritFloodNote,
  rememberedSignatureKey,
  resolveDetectedReportLimit,
  resubmissionOf,
} from './detected-report-limiter';
import { createReportingRequest, type ReportingRequest } from './reporting';

function fakeClock(): { clock: Clock; set: (n: number) => void } {
  let mono = 0;
  return {
    clock: { wallNow: () => -1, monotonicNow: () => mono },
    set: (n) => {
      mono = n;
    },
  };
}

function crashOf(
  name: string,
  reason: string | undefined,
  frames: CrashJson['exception']['frames'],
): CrashJson {
  return {
    exception_type: 'error',
    ndkCrash: false,
    handled: false,
    exception: { name, ...(reason !== undefined ? { reason } : {}), frames },
  };
}

const frame = (trace: string, extra: Partial<{ user: boolean; hidden: boolean }> = {}) => ({
  trace,
  user: true,
  ...extra,
});

function request(
  crash?: CrashJson | NativeCrashJson,
  summary = 'boom',
  type: 'crash' | 'error' = 'crash',
): ReportingRequest {
  return createReportingRequest({
    source: { type, mechanism: 'uncaught' },
    summary,
    ...(crash !== undefined ? { crash } : {}),
  });
}

const same = (): ReportingRequest =>
  request(crashOf('TypeError', 'x is undefined', [frame('at f (app.js:1:2)')]));

describe('detectedReportSignature', () => {
  it('is the report type, exception name, reason and first non-hidden USER frame (what the backend groups on)', () => {
    const a = request(
      crashOf('TypeError', 'r', [
        frame('at hidden (a.js:1:1)', { hidden: true }),
        frame('at lib (vendor.js:1:1)', { user: false }),
        frame('at mine (app.js:3:4)'),
      ]),
    );
    expect(detectedReportSignature(a)).toBe(
      JSON.stringify(['crash', 'TypeError', 'r', 'at mine (app.js:3:4)']),
    );
  });

  it('with no user frame it settles for the first non-hidden system frame, as the worker does', () => {
    const a = request(
      crashOf('E', 'r', [
        frame('at hidden (a.js:1:1)', { user: false, hidden: true }),
        frame('at lib (vendor.js:1:1)', { user: false }),
        frame('at lib2 (vendor.js:2:2)', { user: false }),
      ]),
    );
    expect(detectedReportSignature(a)).toBe(
      JSON.stringify(['crash', 'E', 'r', 'at lib (vendor.js:1:1)']),
    );
  });

  it('equal reports have equal signatures; any grouping input that differs makes them differ', () => {
    const base = detectedReportSignature(same());
    expect(detectedReportSignature(same())).toBe(base);
    const variants = [
      request(crashOf('RangeError', 'x is undefined', [frame('at f (app.js:1:2)')])),
      request(crashOf('TypeError', 'y is undefined', [frame('at f (app.js:1:2)')])),
      request(crashOf('TypeError', 'x is undefined', [frame('at f (app.js:9:2)')])),
      request(
        crashOf('TypeError', 'x is undefined', [frame('at f (app.js:1:2)')]),
        'boom',
        'error',
      ),
      request(crashOf('TypeError', undefined, [frame('at f (app.js:1:2)')])),
    ];
    for (const v of variants) expect(detectedReportSignature(v)).not.toBe(base);
  });

  it('a summary change alone does not change a crash signature (the backend does not group on it)', () => {
    const a = request(crashOf('E', 'r', []), 'one');
    const b = request(crashOf('E', 'r', []), 'two');
    expect(detectedReportSignature(a)).toBe(detectedReportSignature(b));
    expect(detectedReportSignature(a)).toBe(JSON.stringify(['crash', 'E', 'r', null]));
  });

  it('clips a long reason so a huge message cannot make a huge key', () => {
    const long = 'a'.repeat(5000);
    const sig = detectedReportSignature(request(crashOf('E', long, [])));
    expect(sig).toBe(JSON.stringify(['crash', 'E', 'a'.repeat(1024), null]));
  });

  it('clips every free-text part of the key: the name, a location trace, each link, and a summary (R5 iii)', () => {
    const huge = 'x'.repeat(5000);
    const clipped = 'x'.repeat(1024);
    const crash = crashOf(huge, 'r', [frame(huge)]);
    crash.exception.cause = { name: huge, reason: huge, frames: [frame(huge)] };
    expect(detectedReportSignature(request(crash))).toBe(
      JSON.stringify(['crash', clipped, 'r', clipped, [clipped, clipped, clipped]]),
    );
    expect(detectedReportSignature(request(undefined, huge))).toBe(
      JSON.stringify(['crash', 'uncaught', clipped]),
    );
  });

  it('without crash.json: type, mechanism and summary', () => {
    expect(detectedReportSignature(request(undefined, 'Script error.'))).toBe(
      JSON.stringify(['crash', 'uncaught', 'Script error.']),
    );
  });

  it('a null summary (forwarded JSON; assembly reads it as absent) is keyed as absent, not left unreadable', () => {
    const absent = createReportingRequest({ source: { type: 'crash', mechanism: 'uncaught' } });
    const nulled = request(undefined);
    (nulled.report as unknown as Record<string, unknown>).summary = null;
    expect(detectedReportSignature(nulled)).toBe(JSON.stringify(['crash', 'uncaught', null]));
    expect(detectedReportSignature(nulled)).toBe(detectedReportSignature(absent));
  });

  it('a null crash (forwarded JSON) is keyed as absent, and is flood-controlled, not exempt as unreadable', () => {
    const absent = createReportingRequest({
      source: { type: 'crash', mechanism: 'uncaught' },
      summary: 's',
    });
    const nulled = createReportingRequest({
      source: { type: 'crash', mechanism: 'uncaught' },
      summary: 's',
    });
    (nulled.report as unknown as Record<string, unknown>).crash = null;
    expect(detectedReportSignature(nulled)).toBe(JSON.stringify(['crash', 'uncaught', 's']));
    expect(detectedReportSignature(nulled)).toBe(detectedReportSignature(absent));
    expect(floodControlExemption(nulled)).toBeUndefined();
  });

  it('a NATIVE crash (a minidump harvested from disk) has no signature: it says so explicitly, not by failing to read', () => {
    const native: NativeCrashJson = {
      exception_type: 'native',
      ndkCrash: true,
      minidumpFile: 'a.dmp',
    };
    const req = request(native);
    // A crash.json whose `exception` would be READABLE still has no signature when it is native.
    (req.report.crash as unknown as Record<string, unknown>).exception = { name: 'E', frames: [] };
    expect(detectedReportSignature(req)).toBeUndefined();
  });

  describe('the CAUSE chain (the worker signs every link that is not display_only)', () => {
    const withCause = (cause: CrashJson['exception']['cause']): ReportingRequest => {
      const crash = crashOf('TypeError', 'x is undefined', [frame('at f (app.js:1:2)')]);
      if (cause !== undefined) crash.exception.cause = cause;
      return request(crash);
    };
    const link = (name: string, reason: string | undefined, trace?: string) => ({
      name,
      ...(reason !== undefined ? { reason } : {}),
      frames: trace === undefined ? [] : [frame(trace)],
    });

    it('each link adds its name, reason and location after the outer error', () => {
      expect(detectedReportSignature(withCause(link('DbError', 'down', 'at q (db.js:4:5)')))).toBe(
        JSON.stringify([
          'crash',
          'TypeError',
          'x is undefined',
          'at f (app.js:1:2)',
          ['DbError', 'down', 'at q (db.js:4:5)'],
        ]),
      );
      expect(detectedReportSignature(withCause(link('DbError', undefined)))).toBe(
        JSON.stringify([
          'crash',
          'TypeError',
          'x is undefined',
          'at f (app.js:1:2)',
          ['DbError', null, null],
        ]),
      );
    });

    // null is JSON's "absent" (a forwarded or recovered request): a `cause: null` anywhere in the chain ends it. Read as a link it threw,
    // and the report was exempt as unreadable (sent, never flood-controlled).
    it('a null cause ends the chain, exactly as an absent one', () => {
      const none = detectedReportSignature(withCause(undefined));
      expect(none).toBeDefined();
      expect(detectedReportSignature(withCause(null as never))).toBe(none);
      const one = detectedReportSignature(withCause(link('DbError', 'down')));
      expect(
        detectedReportSignature(withCause({ ...link('DbError', 'down'), cause: null } as never)),
      ).toBe(one);
    });

    it('the same outer error with a DIFFERENT cause is a different signature; the same chain is the same', () => {
      const a = detectedReportSignature(withCause(link('DbError', 'down', 'at q (db.js:4:5)')));
      expect(detectedReportSignature(withCause(link('DbError', 'down', 'at q (db.js:4:5)')))).toBe(
        a,
      );
      for (const other of [
        link('NetError', 'down', 'at q (db.js:4:5)'),
        link('DbError', 'up', 'at q (db.js:4:5)'),
        link('DbError', 'down', 'at q (db.js:9:5)'),
      ]) {
        expect(detectedReportSignature(withCause(other))).not.toBe(a);
      }
      expect(detectedReportSignature(withCause(undefined))).not.toBe(a);
    });

    it('a display_only link (a thrown non-Error cause) is not signed, and ends the chain as the worker does', () => {
      const shown = {
        ...link('String', 'why'),
        display_only: true,
        cause: link('DbError', 'down'),
      };
      expect(detectedReportSignature(withCause(shown))).toBe(
        detectedReportSignature(withCause(undefined)),
      );
    });

    it('a deep chain is signed to a bounded depth (10 links) and each link reason is clipped', () => {
      const chain = (n: number, tail: string) => {
        let cause: CrashJson['exception']['cause'] = link('E', tail);
        for (let i = n - 1; i > 0; i--) cause = { ...link('E', `l${i}`), cause };
        return cause;
      };
      expect(detectedReportSignature(withCause(chain(11, 'deep-a')))).toBe(
        detectedReportSignature(withCause(chain(11, 'deep-b'))),
      );
      expect(detectedReportSignature(withCause(chain(10, 'deep-a')))).not.toBe(
        detectedReportSignature(withCause(chain(10, 'deep-b'))),
      );
      const long = detectedReportSignature(withCause(link('E', 'c'.repeat(5000)))) as string;
      expect(long).toContain(JSON.stringify(['E', 'c'.repeat(1024), null]));
    });

    it('two reports that differ only by cause have their own budgets; the same chain shares one', () => {
      const limiter = createDetectedReportLimiter(fakeClock().clock, {
        ...DETECTED_REPORT_LIMIT_DEFAULTS,
        perSignature: 1,
      });
      expect(send(limiter, withCause(link('DbError', 'down'))).admitted).toBe(true);
      expect(send(limiter, withCause(link('NetError', 'down'))).admitted).toBe(true);
      expect(send(limiter, withCause(link('DbError', 'down'))).admitted).toBe(false);
    });
  });

  it('never throws on a hostile report: undefined', () => {
    const hostile = request();
    Object.defineProperty(hostile.report, 'crash', {
      get() {
        throw new Error('hostile');
      },
    });
    expect(detectedReportSignature(hostile)).toBeUndefined();
  });
});

describe('floodControlExemption', () => {
  const detected = (mechanism: Mechanism | undefined, type: 'crash' | 'error' = 'crash') =>
    createReportingRequest({
      source: { type, ...(mechanism !== undefined ? { mechanism } : {}) },
      summary: 's',
    });

  it('the DETECTED mechanisms are flood-controlled: window/process errors, rejections, HTTP errors', () => {
    expect(FLOOD_CONTROLLED_MECHANISMS).toEqual([
      'uncaught',
      'unhandledrejection',
      'http-error',
      ...FRAMEWORK_REPORT_MECHANISMS,
    ]);
    for (const m of FLOOD_CONTROLLED_MECHANISMS) {
      expect(floodControlExemption(detected(m))).toBeUndefined();
      expect(floodControlExemption(detected(m, 'error'))).toBeUndefined();
    }
  });

  it('anything else is not a detected in-page flood: programmatic (logException), hang, snapshot, a dialog, console-error (no producer), none', () => {
    for (const m of [
      'programmatic',
      'hang',
      'snapshot',
      'manual-dialog',
      'console-error',
      undefined,
    ] as const) {
      expect(floodControlExemption(detected(m))).toBe('not-detected');
    }
  });

  it('a bug report is the user asking: never flood-controlled, whatever its mechanism', () => {
    const bug = createReportingRequest({ source: { type: 'shake', mechanism: 'uncaught' } });
    expect(bug.report.type).toBe('bug');
    expect(floodControlExemption(bug)).toBe('bug');
  });

  it('a native crash is exempt for being native', () => {
    expect(
      floodControlExemption(
        request({ exception_type: 'native', ndkCrash: true, minidumpFile: 'a.dmp' }),
      ),
    ).toBe('native');
  });

  it('a request marked exempt (process-fatal, or already limited where it was detected) is exempt', () => {
    const req = same();
    expect(floodControlExemption(req)).toBeUndefined();
    expect(exemptFromFloodControl(req)).toBe(req);
    expect(floodControlExemption(req)).toBe('marked');
    expect(floodControlExemption(same())).toBeUndefined(); // the mark is per request
  });

  it('a report that cannot be read is exempt (fail open: it is sent)', () => {
    const hostile = request();
    Object.defineProperty(hostile.report, 'crash', {
      get() {
        throw new Error('hostile');
      },
    });
    expect(floodControlExemption(hostile)).toBe('unreadable');
    const noSource = { id: 'x', report: same().report } as unknown as ReportingRequest;
    expect(floodControlExemption(noSource)).toBe('unreadable');
  });

  it('a crash whose exception cannot be read (readable type, hostile exception) has no signature: unreadable, sent', () => {
    const hostile = same();
    Object.defineProperty(hostile.report.crash as object, 'exception', {
      get() {
        throw new Error('hostile');
      },
    });
    expect(floodControlExemption(hostile)).toBe('unreadable');
    const limiter = createDetectedReportLimiter(fakeClock().clock, {
      ...DETECTED_REPORT_LIMIT_DEFAULTS,
      perSignature: 1,
    });
    for (let i = 0; i < 3; i++) {
      expect(send(limiter, hostile)).toMatchObject({ admitted: true, exemption: 'unreadable' });
    }
  });
});

describe('resolveDetectedReportLimit', () => {
  it('true / undefined / a bag without fields are the defaults', () => {
    const onError = vi.fn();
    expect(resolveDetectedReportLimit(true, onError)).toEqual(DETECTED_REPORT_LIMIT_DEFAULTS);
    expect(resolveDetectedReportLimit(undefined, onError)).toEqual(DETECTED_REPORT_LIMIT_DEFAULTS);
    expect(resolveDetectedReportLimit({}, onError)).toEqual(DETECTED_REPORT_LIMIT_DEFAULTS);
    expect(onError).not.toHaveBeenCalled();
    expect(DETECTED_REPORT_LIMIT_DEFAULTS).toEqual({
      perSignature: 5,
      perSignatureWindowMs: 600_000,
      maxReports: 100,
      maxReportsWindowMs: 3_600_000,
    });
  });

  it('false disables it', () => {
    expect(resolveDetectedReportLimit(false, vi.fn())).toBe(false);
  });

  it('takes valid fields from a bag', () => {
    expect(
      resolveDetectedReportLimit(
        { perSignature: 2, perSignatureWindowMs: 1000, maxReports: 7, maxReportsWindowMs: 5000 },
        vi.fn(),
      ),
    ).toEqual({
      perSignature: 2,
      perSignatureWindowMs: 1000,
      maxReports: 7,
      maxReportsWindowMs: 5000,
    });
  });

  it('an invalid field keeps its default and is reported, the valid ones are kept', () => {
    for (const bad of [0, -1, Number.NaN, '5', null, Number.POSITIVE_INFINITY]) {
      const onError = vi.fn();
      expect(
        resolveDetectedReportLimit(
          {
            perSignature: bad,
            perSignatureWindowMs: bad,
            maxReports: bad,
            maxReportsWindowMs: bad,
          },
          onError,
        ),
      ).toEqual(DETECTED_REPORT_LIMIT_DEFAULTS);
      expect(onError).toHaveBeenCalledTimes(4);
      expect(String(onError.mock.calls[0]?.[0])).toContain('limitDetectedReports.perSignature');
      expect(String(onError.mock.calls[1]?.[0])).toContain(
        'limitDetectedReports.perSignatureWindowMs',
      );
      expect(String(onError.mock.calls[2]?.[0])).toContain('limitDetectedReports.maxReports');
      expect(String(onError.mock.calls[3]?.[0])).toContain(
        'limitDetectedReports.maxReportsWindowMs',
      );
    }
  });

  it('a fractional count is invalid; the valid fields of the same bag are kept', () => {
    const onError = vi.fn();
    expect(
      resolveDetectedReportLimit(
        {
          perSignature: 1.5,
          perSignatureWindowMs: 2000,
          maxReports: 2.5,
          maxReportsWindowMs: 7000,
        },
        onError,
      ),
    ).toEqual({
      perSignature: 5,
      perSignatureWindowMs: 2000,
      maxReports: 100,
      maxReportsWindowMs: 7000,
    });
    expect(onError).toHaveBeenCalledTimes(2);
    expect(String(onError.mock.calls[0]?.[0])).toBe(
      'Error: Bugsee: ignoring invalid limitDetectedReports.perSignature (expected a positive integer); using 5',
    );
  });

  it('a non-integer window is accepted (it is a duration in ms)', () => {
    expect(
      resolveDetectedReportLimit({ perSignatureWindowMs: 1.5, maxReportsWindowMs: 2.5 }, vi.fn()),
    ).toMatchObject({ perSignatureWindowMs: 1.5, maxReportsWindowMs: 2.5 });
  });

  it('a value that is neither boolean nor bag keeps the defaults (the boolean gate is resolved elsewhere)', () => {
    expect(resolveDetectedReportLimit('yes', vi.fn())).toEqual(DETECTED_REPORT_LIMIT_DEFAULTS);
    expect(resolveDetectedReportLimit([1], vi.fn())).toEqual(DETECTED_REPORT_LIMIT_DEFAULTS);
  });

  it('a hostile bag (throwing getter) keeps the defaults and is reported', () => {
    const onError = vi.fn();
    const bag = {
      get perSignature(): number {
        throw new Error('nope');
      },
    };
    expect(resolveDetectedReportLimit(bag, onError)).toEqual(DETECTED_REPORT_LIMIT_DEFAULTS);
    expect(onError).toHaveBeenCalledTimes(1);
    // A getter that throws AFTER a valid field was read: the whole bag is distrusted, not half-applied.
    const late = {
      perSignature: 2,
      get maxReportsWindowMs(): number {
        throw new Error('late');
      },
    };
    expect(resolveDetectedReportLimit(late, vi.fn())).toEqual(DETECTED_REPORT_LIMIT_DEFAULTS);
  });
});

/** Decide and, when admitted, commit: the report is really sent. */
function send(limiter: DetectedReportLimiter, req: ReportingRequest): DetectedReportAdmission {
  const decision = limiter.admit(req);
  if (decision.admitted) decision.commit();
  return decision;
}

const verdictOf = (d: DetectedReportAdmission) =>
  d.note === undefined ? { admitted: d.admitted } : { admitted: d.admitted, note: d.note };

describe('createDetectedReportLimiter', () => {
  const limits = {
    perSignature: 3,
    perSignatureWindowMs: 1000,
    maxReports: 10,
    maxReportsWindowMs: 5000,
  };

  it('admits a burst of identical reports, then drops the rest of the window', () => {
    const { clock } = fakeClock();
    const limiter = createDetectedReportLimiter(clock, limits);
    const verdicts = Array.from({ length: 6 }, () => send(limiter, same()).admitted);
    expect(verdicts).toEqual([true, true, true, false, false, false]);
  });

  it('a SLIDING window: after it, a fresh burst of perSignature (not one more per window)', () => {
    const { clock, set } = fakeClock();
    const limiter = createDetectedReportLimiter(clock, limits);
    const burst = () => Array.from({ length: 5 }, () => send(limiter, same()).admitted);
    expect(burst()).toEqual([true, true, true, false, false]);
    set(999);
    expect(send(limiter, same()).admitted).toBe(false);
    set(1000);
    expect(burst()).toEqual([true, true, true, false, false]);
  });

  it('refills as the window rolls on, and the next admitted repeat says how many were dropped', () => {
    const { clock, set } = fakeClock();
    const limiter = createDetectedReportLimiter(clock, limits);
    for (let i = 0; i < 3; i++)
      expect(verdictOf(send(limiter, same()))).toEqual({ admitted: true });
    for (let i = 0; i < 4; i++) expect(send(limiter, same()).admitted).toBe(false);
    set(1000);
    expect(verdictOf(send(limiter, same()))).toEqual({
      admitted: true,
      note: [
        'Not sent (flood control): 4 repeats of this error since its previous report.',
        'Not sent (flood control): 4 detected reports since the previous detected report sent (the repeats above included).',
      ].join('\n'),
    });
    // The counters were reset by that report being sent.
    expect(verdictOf(send(limiter, same()))).toEqual({ admitted: true });
  });

  it('singular wording for one drop', () => {
    const { clock, set } = fakeClock();
    const limiter = createDetectedReportLimiter(clock, { ...limits, perSignature: 1 });
    send(limiter, same());
    send(limiter, same());
    set(1000);
    expect(send(limiter, same()).note).toBe(
      [
        'Not sent (flood control): 1 repeat of this error since its previous report.',
        'Not sent (flood control): 1 detected report since the previous detected report sent (the repeats above included).',
      ].join('\n'),
    );
  });

  it('a different error has its own budget, and its admission reports only the global drop count', () => {
    const { clock } = fakeClock();
    const limiter = createDetectedReportLimiter(clock, limits);
    for (let i = 0; i < 5; i++) send(limiter, same()); // 3 in, 2 dropped
    const other = request(crashOf('Other', 'o', [frame('at g (app.js:5:5)')]));
    expect(verdictOf(send(limiter, other))).toEqual({
      admitted: true,
      note: 'Not sent (flood control): 2 detected reports since the previous detected report sent.',
    });
  });

  // A report forwarded from another client (an Electron renderer) may carry a note that client already counted as noted. If THIS
  // limiter drops it, that count would exist nowhere: the dropped report carries it into this limiter's owed drops instead.
  describe('a note carried by a forwarded report', () => {
    it('an admitted report records how many drops its note reports (0 without a note)', () => {
      const { clock } = fakeClock();
      const limiter = createDetectedReportLimiter(clock, { ...limits, perSignature: 1 });
      const first = same();
      send(limiter, first);
      expect(floodNoteCount(first)).toBe(0);
      send(limiter, same());
      send(limiter, same()); // 2 dropped
      const other = request(crashOf('Other', 'o', [frame('at g (app.js:5:5)')]));
      expect(send(limiter, other).note).toContain('2 detected reports');
      expect(floodNoteCount(other)).toBe(2);
      expect(floodNoteCount(request())).toBe(0); // never decided
    });

    it('a dropped report that carries N adds N to the owed drops (signature budget), noted on the next report sent', () => {
      const { clock } = fakeClock();
      const limiter = createDetectedReportLimiter(clock, { ...limits, perSignature: 1 });
      send(limiter, same());
      expect(send(limiter, carryFloodNote(same(), 7)).admitted).toBe(false);
      const other = request(crashOf('Other', 'o', [frame('at g (app.js:5:5)')]));
      expect(send(limiter, other).note).toBe(
        'Not sent (flood control): 8 detected reports since the previous detected report sent.',
      );
    });

    it('a MARKED report (not limited, but it carries the note) records its count too', () => {
      const { clock } = fakeClock();
      const limiter = createDetectedReportLimiter(clock, { ...limits, perSignature: 1 });
      send(limiter, same());
      send(limiter, same()); // 1 dropped
      const fatal = exemptFromFloodControl(same());
      expect(send(limiter, fatal).note).toContain('1 detected report');
      expect(floodNoteCount(fatal)).toBe(1);
    });

    it('a cap drop carries it too', () => {
      const { clock, set } = fakeClock();
      const limiter = createDetectedReportLimiter(clock, { ...limits, maxReports: 1 });
      send(limiter, same());
      const carrier = carryFloodNote(request(crashOf('B', 'b', [frame('at b (app.js:2:2)')])), 3);
      expect(send(limiter, carrier).admitted).toBe(false);
      expect(floodNoteCount(carrier)).toBe(0); // dropped: it noted nothing here
      set(limits.maxReportsWindowMs); // the cap's window has rolled on
      const other = request(crashOf('Other', 'o', [frame('at g (app.js:5:5)')]));
      expect(send(limiter, other).note).toBe(
        'Not sent (flood control): 4 detected reports since the previous detected report sent.',
      );
    });

    it('an ADMITTED report that carries a note adds nothing: its own description says it', () => {
      const { clock } = fakeClock();
      const limiter = createDetectedReportLimiter(clock, { ...limits, perSignature: 1 });
      expect(send(limiter, carryFloodNote(same(), 7)).admitted).toBe(true);
      const other = request(crashOf('Other', 'o', [frame('at g (app.js:5:5)')]));
      expect(send(limiter, other).note).toBeUndefined();
    });

    it('only a positive whole count is carried, and a huge one is bounded', () => {
      const { clock } = fakeClock();
      const limiter = createDetectedReportLimiter(clock, { ...limits, perSignature: 1 });
      send(limiter, same());
      for (const bogus of [-3, 0, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        send(limiter, carryFloodNote(same(), bogus));
      }
      send(limiter, carryFloodNote(same(), 1e12));
      const other = request(crashOf('Other', 'o', [frame('at g (app.js:5:5)')]));
      expect(send(limiter, other).note).toBe(
        `Not sent (flood control): ${6 + 1_000_000} detected reports since the previous detected report sent.`,
      );
    });
  });

  describe('two-phase: a decision spends nothing until it is committed (the report really sent)', () => {
    it('an admitted report that is never committed (vetoed by the app) spends no budget', () => {
      const { clock } = fakeClock();
      const limiter = createDetectedReportLimiter(clock, {
        ...limits,
        perSignature: 1,
        maxReports: 1,
      });
      for (let i = 0; i < 10; i++) expect(limiter.admit(same()).admitted).toBe(true);
      expect(send(limiter, same()).admitted).toBe(true);
      expect(limiter.admit(same()).admitted).toBe(false); // the committed one spent the signature budget
    });

    it('the drop counts are cleared only when a report that carries them is committed', () => {
      const { clock, set } = fakeClock();
      const limiter = createDetectedReportLimiter(clock, { ...limits, perSignature: 1 });
      send(limiter, same());
      send(limiter, same()); // dropped
      send(limiter, same()); // dropped
      set(1000);
      const vetoed = limiter.admit(same());
      expect(vetoed.note).toContain('2 repeats of this error');
      // not committed: the next report still carries both drops
      const sent = limiter.admit(same());
      expect(sent.note).toBe(
        [
          'Not sent (flood control): 2 repeats of this error since its previous report.',
          'Not sent (flood control): 2 detected reports since the previous detected report sent (the repeats above included).',
        ].join('\n'),
      );
      sent.commit();
      set(2000);
      expect(verdictOf(send(limiter, same()))).toEqual({ admitted: true });
    });

    it('a commit clears only the drops its note counted (drops decided in between stay owed)', () => {
      const { clock, set } = fakeClock();
      const limiter = createDetectedReportLimiter(clock, { ...limits, perSignature: 1 });
      const other = (i: number) => request(crashOf('O', `o${i}`, []));
      send(limiter, same());
      send(limiter, same()); // 1 dropped
      set(1000);
      const pending = limiter.admit(same()); // notes 1
      send(limiter, other(0)); // admitted, carries 1 too, committed: clears the global count
      send(limiter, other(0)); // dropped: 1 new global drop, 1 repeat of other(0)
      pending.commit();
      set(2000);
      expect(send(limiter, other(1)).note).toBe(
        'Not sent (flood control): 1 detected report since the previous detected report sent.',
      );
    });

    it('repeats of the SAME error dropped while its report awaits commit stay owed to its next report', () => {
      const { clock, set } = fakeClock();
      const limiter = createDetectedReportLimiter(clock, {
        ...limits,
        perSignature: 1,
        perSignatureWindowMs: 1000,
        maxReports: 3,
      });
      send(limiter, same());
      send(limiter, same()); // 1 repeat dropped (signature)
      set(1000);
      const pending = limiter.admit(same()); // notes that 1 repeat
      expect(pending.note).toContain('1 repeat of this error');
      send(limiter, request(crashOf('A', 'a', []))); // carries the global drop, clears it
      send(limiter, request(crashOf('B', 'b', []))); // the cap (3) is now full
      expect(limiter.admit(same()).admitted).toBe(false); // a repeat dropped while `pending` waits
      pending.commit();
      set(6000);
      expect(send(limiter, same()).note).toBe(
        [
          'Not sent (flood control): 1 repeat of this error since its previous report.',
          'Not sent (flood control): 1 detected report since the previous detected report sent (the repeats above included).',
        ].join('\n'),
      );
    });

    it('commit is idempotent: a second call spends nothing more', () => {
      const { clock } = fakeClock();
      const limiter = createDetectedReportLimiter(clock, { ...limits, perSignature: 2 });
      const d = limiter.admit(same());
      d.commit();
      d.commit();
      d.commit();
      expect(send(limiter, same()).admitted).toBe(true); // 2nd of 2
      expect(send(limiter, same()).admitted).toBe(false);
    });
  });

  describe('the long-window cap (maxReports per maxReportsWindowMs), any signature', () => {
    const distinct = (i: number) => request(crashOf('E', `r${i}`, []));

    it('caps detected reports per window, then admits again once it rolls on, noting what it dropped', () => {
      const { clock, set } = fakeClock();
      const onError = vi.fn();
      const limiter = createDetectedReportLimiter(clock, { ...limits, maxReports: 4 }, { onError });
      expect([0, 1, 2, 3, 4, 5].map((i) => send(limiter, distinct(i)).admitted)).toEqual([
        true,
        true,
        true,
        true,
        false,
        false,
      ]);
      set(4999);
      expect(send(limiter, distinct(98)).admitted).toBe(false);
      set(5000); // the window rolled on: the cap is not for the life of the client
      expect(verdictOf(send(limiter, distinct(99)))).toEqual({
        admitted: true,
        note: 'Not sent (flood control): 3 detected reports since the previous detected report sent.',
      });
      expect(onError).toHaveBeenCalledTimes(1);
      expect(String(onError.mock.calls[0]?.[0])).toMatch(
        /flood control: dropping detected reports beyond 4 per 5000 ms/i,
      );
    });

    it('drops by signature AND by the cap in one limiter: onError once per kind, twice in all', () => {
      const { clock } = fakeClock();
      const onError = vi.fn();
      const limiter = createDetectedReportLimiter(
        clock,
        { ...limits, perSignature: 1, maxReports: 3 },
        { onError },
      );
      send(limiter, same());
      send(limiter, same()); // signature drop
      send(limiter, same()); // signature drop again: not told twice
      send(limiter, distinct(0));
      send(limiter, distinct(1));
      send(limiter, distinct(2)); // cap drop
      send(limiter, distinct(3)); // cap drop again
      expect(onError).toHaveBeenCalledTimes(2);
      expect(String(onError.mock.calls[0]?.[0])).toMatch(
        /repeats of an error beyond 1 per 1000 ms/,
      );
      expect(String(onError.mock.calls[1]?.[0])).toMatch(/detected reports beyond 3 per 5000 ms/);
    });
  });

  it('reports the FIRST drop of each kind once through onError (never per drop)', () => {
    const { clock } = fakeClock();
    const onError = vi.fn();
    const limiter = createDetectedReportLimiter(clock, limits, { onError });
    for (let i = 0; i < 50; i++) send(limiter, same());
    expect(onError).toHaveBeenCalledTimes(1);
    expect(String(onError.mock.calls[0]?.[0])).toBe(
      'Error: Bugsee flood control: dropping repeats of an error beyond 3 per 1000 ms (a sliding window). Further drops are counted and noted on the next detected report sent; tune or disable with the limitDetectedReports launch option.',
    );
  });

  it('a throwing onError does not change the verdict', () => {
    const { clock } = fakeClock();
    const limiter = createDetectedReportLimiter(
      clock,
      { ...limits, perSignature: 1 },
      {
        onError: () => {
          throw new Error('sink');
        },
      },
    );
    expect(send(limiter, same()).admitted).toBe(true);
    expect(send(limiter, same()).admitted).toBe(false);
  });

  it('a drop by the signature budget does not spend the cap', () => {
    const { clock } = fakeClock();
    const limiter = createDetectedReportLimiter(clock, {
      ...limits,
      perSignature: 1,
      maxReports: 2,
    });
    for (let i = 0; i < 10; i++) send(limiter, same()); // 1 admitted, 9 dropped by signature
    expect(send(limiter, request(crashOf('B', 'b', []))).admitted).toBe(true); // cap 2 not spent by drops
    expect(send(limiter, request(crashOf('C', 'c', []))).admitted).toBe(false); // cap 2 spent by the two sent
  });

  it('a drop by the cap does not spend the signature budget (that error is not silenced after the flood)', () => {
    const { clock, set } = fakeClock();
    const limiter = createDetectedReportLimiter(clock, {
      ...limits,
      perSignature: 2,
      perSignatureWindowMs: 600_000,
      maxReports: 1,
      maxReportsWindowMs: 1000,
    });
    send(limiter, request(crashOf('A', 'a', []))); // the cap is full
    for (let i = 0; i < 5; i++) expect(send(limiter, same()).admitted).toBe(false);
    set(1000);
    expect(send(limiter, same()).admitted).toBe(true);
    set(2000);
    expect(send(limiter, same()).admitted).toBe(true); // the full signature budget of 2
    set(3000);
    expect(send(limiter, same()).admitted).toBe(false);
  });

  it('both bounds exhausted at once: the CAP is asked first, so its kind is the one told', () => {
    const { clock } = fakeClock();
    const onError = vi.fn();
    const limiter = createDetectedReportLimiter(
      clock,
      { ...limits, perSignature: 2, maxReports: 2 },
      { onError },
    );
    send(limiter, same());
    send(limiter, same()); // both the signature budget and the cap are now spent
    expect(send(limiter, same()).admitted).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(String(onError.mock.calls[0]?.[0])).toMatch(
      /dropping detected reports beyond 2 per 5000 ms/,
    );
  });

  it('disabled (false): no signature budget and no cap: every detected report is admitted', () => {
    const { clock } = fakeClock();
    const onError = vi.fn();
    const unlimited = createDetectedReportLimiter(clock, false, { onError });
    expect(Array.from({ length: 500 }, () => send(unlimited, same()).admitted)).not.toContain(
      false,
    );
    for (let i = 0; i < 500; i++) {
      expect(send(unlimited, request(crashOf('E', `r${i}`, []))).admitted).toBe(true);
    }
    expect(onError).not.toHaveBeenCalled();
  });

  it('disabled (false): no entry point counts, notes or tells anything (refused, notSent, droppedUpstream, release)', () => {
    const { clock } = fakeClock();
    const onError = vi.fn();
    const off = createDetectedReportLimiter(clock, false, { onError });
    off.refused(carryFloodNote(same(), 3));
    off.notSent(carryFloodNote(same(), 2));
    off.droppedUpstream(5, 'dropping what a window forwards beyond 10 a minute');
    const lost = off.admit(carryFloodNote(same(), 4));
    lost.commit();
    lost.release();
    const marked = off.admit(exemptFromFloodControl(same()));
    expect(marked.note).toBeUndefined();
    const next = send(off, same());
    expect(verdictOf(next)).toEqual({ admitted: true });
    expect(floodNoteCount(same())).toBe(0);
    expect(onError).not.toHaveBeenCalled();
  });

  it('an exempt report is always admitted, spends nothing, and says why', () => {
    const { clock } = fakeClock();
    const limiter = createDetectedReportLimiter(clock, {
      ...limits,
      perSignature: 1,
      maxReports: 1,
    });
    const native = () =>
      request({ exception_type: 'native', ndkCrash: true, minidumpFile: 'a.dmp' });
    const fatal = () => exemptFromFloodControl(same());
    for (let i = 0; i < 5; i++) {
      expect(send(limiter, native())).toMatchObject({ admitted: true, exemption: 'native' });
      expect(send(limiter, fatal())).toMatchObject({ admitted: true, exemption: 'marked' });
    }
    expect(send(limiter, same())).toMatchObject({ admitted: true }); // nothing was spent
    expect(send(limiter, same()).exemption).toBeUndefined();
  });

  describe('the drop note on an EXEMPT detected report (a process-fatal crash is the last report: it must say what was dropped)', () => {
    const owed = () => {
      const { clock, set } = fakeClock();
      const limiter = createDetectedReportLimiter(clock, { ...limits, perSignature: 1 });
      send(limiter, same());
      send(limiter, same()); // dropped
      return { limiter, set };
    };

    it('a marked detected report carries the note, and committing it clears what it noted', () => {
      const { limiter, set } = owed();
      const fatal = limiter.admit(exemptFromFloodControl(same()));
      expect(verdictOf(fatal)).toEqual({
        admitted: true,
        note: [
          'Not sent (flood control): 1 repeat of this error since its previous report.',
          'Not sent (flood control): 1 detected report since the previous detected report sent (the repeats above included).',
        ].join('\n'),
      });
      expect(fatal.exemption).toBe('marked');
      // not committed yet: still owed
      expect(limiter.admit(exemptFromFloodControl(same())).note).toContain('1 repeat');
      fatal.commit();
      set(1000);
      expect(verdictOf(send(limiter, same()))).toEqual({ admitted: true });
    });

    it('it spends no budget: the next limited report is still admitted on its own budget', () => {
      const { clock } = fakeClock();
      const limiter = createDetectedReportLimiter(clock, {
        ...limits,
        perSignature: 1,
        maxReports: 1,
      });
      for (let i = 0; i < 3; i++) send(limiter, exemptFromFloodControl(same()));
      expect(send(limiter, same()).admitted).toBe(true);
    });

    it('a different marked error carries only the global count (its own signature has no drops)', () => {
      const { limiter } = owed();
      expect(send(limiter, exemptFromFloodControl(request(crashOf('Fatal', 'f', [])))).note).toBe(
        'Not sent (flood control): 1 detected report since the previous detected report sent.',
      );
    });

    it('a bug report, a logException report and a native crash never carry it, and leave it owed', () => {
      const { limiter, set } = owed();
      const bug = createReportingRequest({ source: { type: 'shake' }, summary: 'b' });
      const programmatic = createReportingRequest({
        source: { type: 'error', mechanism: 'programmatic' },
        summary: 'p',
        crash: crashOf('E', 'p', []),
      });
      const native = request({ exception_type: 'native', ndkCrash: true, minidumpFile: 'a.dmp' });
      for (const r of [bug, programmatic, native, exemptFromFloodControl(native)]) {
        expect(send(limiter, r).note).toBeUndefined();
      }
      set(1000);
      expect(send(limiter, same()).note).toContain('1 repeat of this error');
    });

    it('a marked report that cannot be read carries nothing (fail open, nothing cleared)', () => {
      const { limiter, set } = owed();
      const hostile = exemptFromFloodControl(same());
      Object.defineProperty(hostile.report.crash as object, 'exception', {
        get() {
          throw new Error('hostile');
        },
      });
      expect(send(limiter, hostile)).toMatchObject({ admitted: true, exemption: 'marked' });
      expect(send(limiter, hostile).note).toBeUndefined();
      set(1000);
      expect(send(limiter, same()).note).toContain('1 repeat of this error');
    });
  });

  describe('release: a committed report that never reached the pipeline owes its note again', () => {
    it('restores the counts its commit cleared', () => {
      const { clock, set } = fakeClock();
      const limiter = createDetectedReportLimiter(clock, { ...limits, perSignature: 1 });
      send(limiter, same());
      send(limiter, same()); // dropped
      set(1000);
      const lost = limiter.admit(same());
      lost.commit();
      lost.release();
      lost.release(); // idempotent
      set(2000);
      expect(send(limiter, same()).note).toBe(
        [
          'Not sent (flood control): 1 repeat of this error since its previous report.',
          'Not sent (flood control): 1 detected report since the previous detected report sent (the repeats above included).',
        ].join('\n'),
      );
    });

    it('before commit, and on an exempt report, it is a no-op', () => {
      const { clock, set } = fakeClock();
      const limiter = createDetectedReportLimiter(clock, { ...limits, perSignature: 1 });
      send(limiter, same());
      send(limiter, same()); // dropped
      set(1000);
      limiter.admit(same()).release();
      limiter
        .admit(request({ exception_type: 'native', ndkCrash: true, minidumpFile: 'a' }))
        .release();
      const sent = send(limiter, same());
      expect(sent.note).toContain('1 repeat');
      set(2000);
      expect(verdictOf(send(limiter, same()))).toEqual({ admitted: true });
    });

    it('a released report owes again the note it CARRIED too (another client counted it noted; it never left here)', () => {
      const { clock } = fakeClock();
      const limiter = createDetectedReportLimiter(clock, limits);
      const lost = limiter.admit(carryFloodNote(same(), 4));
      lost.commit();
      lost.release();
      lost.release(); // idempotent
      expect(send(limiter, same()).note).toBe(
        'Not sent (flood control): 4 detected reports since the previous detected report sent.',
      );
      const never = limiter.admit(carryFloodNote(same(), 9));
      never.release(); // never committed: nothing to give back
      const marked = limiter.admit(
        exemptFromFloodControl(carryFloodNote(request(crashOf('F', 'f', [])), 2)),
      );
      marked.commit();
      marked.release();
      expect(send(limiter, request(crashOf('G', 'g', []))).note).toBe(
        'Not sent (flood control): 2 detected reports since the previous detected report sent.',
      );
    });

    it('releases a marked report the same way', () => {
      const { clock } = fakeClock();
      const limiter = createDetectedReportLimiter(clock, { ...limits, perSignature: 1 });
      send(limiter, same());
      send(limiter, same()); // dropped
      const fatal = limiter.admit(exemptFromFloodControl(request(crashOf('F', 'f', []))));
      fatal.commit();
      fatal.release();
      expect(send(limiter, request(crashOf('G', 'g', []))).note).toBe(
        'Not sent (flood control): 1 detected report since the previous detected report sent.',
      );
    });

    it('does not take back what a LATER commit noted (only lowers what its own commit raised)', () => {
      const { clock } = fakeClock();
      const limiter = createDetectedReportLimiter(clock, { ...limits, perSignature: 1 });
      send(limiter, same());
      send(limiter, same()); // 1 global drop
      const first = limiter.admit(request(crashOf('A', 'a', [])));
      first.commit(); // noted 1
      send(limiter, same()); // a 2nd global drop
      send(limiter, request(crashOf('B', 'b', []))); // notes the 2nd: noted 2
      first.release(); // owes its 1 again
      expect(send(limiter, request(crashOf('C', 'c', []))).note).toBe(
        'Not sent (flood control): 1 detected report since the previous detected report sent.',
      );
    });
  });

  it('commits out of order for ONE error: the earlier decision never lowers the repeats a later one noted', () => {
    const { clock, set } = fakeClock();
    const limiter = createDetectedReportLimiter(clock, {
      ...limits,
      perSignature: 1,
      perSignatureWindowMs: 1000,
      maxReports: 3,
    });
    send(limiter, same());
    send(limiter, same()); // repeat 1 (signature)
    set(1000);
    const a1 = limiter.admit(same()); // notes 1 repeat
    expect(a1.note).toContain('1 repeat of this error');
    send(limiter, request(crashOf('A', 'a', [])));
    send(limiter, request(crashOf('B', 'b', []))); // the cap is full
    expect(limiter.admit(same()).admitted).toBe(false); // repeat 2 (cap)
    set(5000);
    const a2 = limiter.admit(same()); // notes both repeats
    expect(a2.note).toContain('2 repeats of this error');
    a2.commit();
    a1.commit(); // late: must not take the repeats noted back from 2 to 1
    set(7000);
    expect(verdictOf(send(limiter, same()))).toEqual({ admitted: true });
  });

  it('commits out of order: a late commit of an earlier decision never lowers what a later one noted', () => {
    const { clock } = fakeClock();
    const limiter = createDetectedReportLimiter(clock, { ...limits, perSignature: 1 });
    send(limiter, same());
    send(limiter, same()); // 1 global drop
    const a = limiter.admit(request(crashOf('A', 'a', []))); // notes 1
    send(limiter, same()); // a 2nd global drop
    const b = limiter.admit(request(crashOf('B', 'b', []))); // notes 2
    expect(b.note).toContain('2 detected reports');
    b.commit();
    a.commit(); // must not take `noted` back from 2 to 1
    expect(verdictOf(send(limiter, request(crashOf('C', 'c', []))))).toEqual({ admitted: true });
  });

  it('remembers a bounded number of signatures (oldest forgotten first, its budget starts over)', () => {
    const { clock } = fakeClock();
    const limiter = createDetectedReportLimiter(
      clock,
      { perSignature: 1, perSignatureWindowMs: 1000, maxReports: 10_000, maxReportsWindowMs: 1000 },
      { maxSignatures: 3 },
    );
    const sig = (i: number) => request(crashOf('E', `r${i}`, []));
    for (const i of [0, 1, 2]) expect(send(limiter, sig(i)).admitted).toBe(true);
    expect(send(limiter, sig(0)).admitted).toBe(false); // still remembered: 0 is now the most recent
    expect(send(limiter, sig(3)).admitted).toBe(true); // evicts the LEAST recently seen: 1
    expect(send(limiter, sig(2)).admitted).toBe(false); // 2 still remembered
    expect(send(limiter, sig(1)).admitted).toBe(true); // 1 was forgotten: a fresh budget
  });

  // A signature can be long (11 links x 3 parts x 1024 chars, more with JSON escapes): 256 of them held as they are could reach tens of
  // MB. The limiter remembers a long one by a fixed-size digest instead; a short one (nearly all) as it is.
  describe('the remembered key is bounded', () => {
    // cyrb53 (bryc's public-domain reference). The seed-0 values are the reference's own published examples; the rest were computed
    // with the reference implementation copied verbatim, so a changed constant, lane or seed fails here.
    it('hash53 is cyrb53: the reference outputs for both seeds', () => {
      expect(hash53('a', 0)).toBe(7929297801672961);
      expect(hash53('b', 0)).toBe(8684336938537663);
      expect(hash53('revenge', 0)).toBe(4051478007546757);
      expect(hash53('revenue', 0)).toBe(8309097637345594);
      expect(hash53('a', 1)).toBe(5368154436228575);
      expect(hash53('b', 1)).toBe(217965353842102);
      expect(hash53('revenge', 1)).toBe(159804134958634);
      expect(hash53('revenue', 1)).toBe(8697026808958300);
    });

    it('a long key is exactly `#<length>:<seed-0 digest>:<seed-1 digest>` in base 36, non-ASCII included', () => {
      expect(rememberedSignatureKey('a'.repeat(2049))).toBe('#2049:n4eraq6b7c:1j85q6gm72t');
      const mixed = `${'x'.repeat(2000)}\u00fc\u20ac\u{1F600}${'y'.repeat(100)}`;
      expect(rememberedSignatureKey(mixed)).toBe('#2104:dku8hpifw5:375jj7w6ug');
      const cyrillic = `\u041e\u0448\u0438\u0431\u043a\u0430: ${'\u0436'.repeat(2100)}`;
      expect(rememberedSignatureKey(cyrillic)).toBe('#2108:272klusq2t0:fishc2eii3');
    });

    it('long signatures of EQUAL length sharing a prefix and a suffix get different keys', () => {
      const around = (c: string): string => `${'p'.repeat(1500)}${c}${'s'.repeat(1500)}`;
      const a = rememberedSignatureKey(around('a'));
      const b = rememberedSignatureKey(around('b'));
      expect(around('a').length).toBe(around('b').length);
      expect(a).not.toBe(b);
      expect(a.split(':')[1]).not.toBe(b.split(':')[1]); // each digest on its own tells them apart
      expect(a.split(':')[2]).not.toBe(b.split(':')[2]);
    });

    const longChain = (tail: string): ReportingRequest => {
      const crash = crashOf('E', 'r'.repeat(1024), [frame('t'.repeat(1024))]);
      let cause: CrashJson['exception']['cause'] = { name: 'E', reason: tail, frames: [] };
      for (let i = 0; i < 9; i++)
        cause = { name: 'E', reason: `${'x'.repeat(1000)}${i}`, frames: [], cause };
      crash.exception.cause = cause;
      return request(crash);
    };

    it('a short signature is remembered as it is; a long one by a digest of at most 64 chars, the same for the same signature', () => {
      const short = detectedReportSignature(same()) as string;
      expect(rememberedSignatureKey(short)).toBe(short);
      const atLimit = 'a'.repeat(2048);
      expect(rememberedSignatureKey(atLimit)).toBe(atLimit);
      const long = detectedReportSignature(longChain('tail-a')) as string;
      expect(long.length).toBeGreaterThan(10_000);
      const key = rememberedSignatureKey(long);
      expect(key.length).toBeLessThanOrEqual(64);
      expect(key.startsWith('#')).toBe(true); // never a JSON signature (they start with `[`): the two kinds cannot meet
      expect(rememberedSignatureKey(detectedReportSignature(longChain('tail-a')) as string)).toBe(
        key,
      );
      expect(rememberedSignatureKey('a'.repeat(2049))).not.toBe(
        rememberedSignatureKey('b'.repeat(2049)),
      );
    });

    it('long signatures that differ only at the end (or only in the middle, keeping the length) keep their own budgets', () => {
      const limiter = createDetectedReportLimiter(fakeClock().clock, {
        ...DETECTED_REPORT_LIMIT_DEFAULTS,
        perSignature: 1,
      });
      expect(send(limiter, longChain('tail-a')).admitted).toBe(true);
      expect(send(limiter, longChain('tail-a')).admitted).toBe(false); // the same: one budget
      expect(send(limiter, longChain('tail-b')).admitted).toBe(true); // differs only in the last link
      // a MARKED report of the same long signature finds the entry its repeats were counted on: the two paths remember by one key
      expect(limiter.admit(exemptFromFloodControl(longChain('tail-a'))).note).toContain(
        '1 repeat of this error',
      );
      const middle = (c: string): string => `${'m'.repeat(3000)}${c}${'m'.repeat(3000)}`;
      expect(rememberedSignatureKey(middle('a'))).not.toBe(rememberedSignatureKey(middle('b')));
    });
  });

  it('remembers 256 signatures by default (T3)', () => {
    const { clock } = fakeClock();
    const limiter = createDetectedReportLimiter(clock, {
      perSignature: 1,
      perSignatureWindowMs: 1000,
      maxReports: 10_000,
      maxReportsWindowMs: 1000,
    });
    const sig = (i: number) => request(crashOf('E', `r${i}`, []));
    for (let i = 0; i < 256; i++) expect(send(limiter, sig(i)).admitted).toBe(true);
    expect(send(limiter, sig(0)).admitted).toBe(false); // 256 remembered: the first one still is (255 would have forgotten it)
    expect(send(limiter, sig(256)).admitted).toBe(true); // the 257th evicts the least recently seen: 1
    expect(send(limiter, sig(1)).admitted).toBe(true); // forgotten (257 would still remember it): a fresh budget
  });

  it('a report the CAP drops creates no signature entry, so a flood of distinct errors cannot evict the budgets of others', () => {
    const { clock, set } = fakeClock();
    const limiter = createDetectedReportLimiter(
      clock,
      { perSignature: 1, perSignatureWindowMs: 10_000, maxReports: 2, maxReportsWindowMs: 1000 },
      { maxSignatures: 2 },
    );
    const sig = (r: string) => request(crashOf('E', r, []));
    expect(send(limiter, sig('a')).admitted).toBe(true);
    expect(send(limiter, sig('b')).admitted).toBe(true); // the cap is full
    for (const r of ['c', 'd', 'e']) expect(send(limiter, sig(r)).admitted).toBe(false);
    set(1000); // the cap reopens; a's budget has not
    expect(send(limiter, sig('a')).admitted).toBe(false); // still remembered, still limited
    expect(send(limiter, sig('b')).admitted).toBe(false);
  });

  it('a cap drop of a signature that IS remembered counts as its repeat', () => {
    const { clock, set } = fakeClock();
    const limiter = createDetectedReportLimiter(clock, {
      ...limits,
      perSignature: 5,
      maxReports: 2,
    });
    send(limiter, same());
    send(limiter, request(crashOf('B', 'b', []))); // the cap is full
    expect(send(limiter, same()).admitted).toBe(false);
    set(5000);
    expect(send(limiter, same()).note).toContain(
      '1 repeat of this error since its previous report',
    );
  });

  it('an error never sent before says its drops were EARLIER occurrences, not repeats "since its previous report"', () => {
    const { clock, set } = fakeClock();
    const limiter = createDetectedReportLimiter(clock, {
      ...limits,
      perSignature: 5,
      maxReports: 1,
    });
    expect(limiter.admit(same()).admitted).toBe(true); // vetoed by the app: never committed, never sent
    send(limiter, request(crashOf('B', 'b', []))); // the cap is full
    send(limiter, same()); // dropped by the cap: an occurrence of an error never sent
    send(limiter, same());
    set(5000);
    expect(send(limiter, same()).note).toBe(
      [
        'Not sent (flood control): 2 earlier occurrences of this error.',
        'Not sent (flood control): 2 detected reports since the previous detected report sent (the repeats above included).',
      ].join('\n'),
    );
  });

  it('singular wording for one earlier occurrence; a released report does not count as sent', () => {
    const { clock, set } = fakeClock();
    const limiter = createDetectedReportLimiter(clock, {
      ...limits,
      perSignature: 5,
      maxReports: 1,
    });
    const lost = limiter.admit(same());
    lost.commit();
    lost.release(); // never reached the pipeline: not sent
    set(5000);
    limiter.admit(same()); // vetoed
    send(limiter, request(crashOf('B', 'b', []))); // the cap is full
    send(limiter, same()); // dropped
    set(10_000);
    expect(send(limiter, same()).note?.split('\n')[0]).toBe(
      'Not sent (flood control): 1 earlier occurrence of this error.',
    );
  });

  it('a committed MARKED report counts as sent: later drops are repeats since it', () => {
    const { clock, set } = fakeClock();
    const limiter = createDetectedReportLimiter(clock, {
      ...limits,
      perSignature: 5,
      maxReports: 1,
    });
    limiter.admit(same()); // remembered, never sent
    send(limiter, exemptFromFloodControl(same()));
    send(limiter, request(crashOf('B', 'b', []))); // the cap is full
    send(limiter, same()); // dropped
    set(5000);
    expect(send(limiter, same()).note?.split('\n')[0]).toBe(
      'Not sent (flood control): 1 repeat of this error since its previous report.',
    );
  });

  it('T1: releasing a report after an earlier commit noted the same repeats gives back only its OWN batch', () => {
    const { clock, set } = fakeClock();
    const limiter = createDetectedReportLimiter(clock, { ...limits, perSignature: 1 });
    send(limiter, same());
    send(limiter, same()); // repeat 1
    set(1000);
    expect(send(limiter, same()).note).toContain('1 repeat'); // committed: repeat 1 noted
    send(limiter, same()); // repeat 2
    set(2000);
    const lost = limiter.admit(same());
    expect(lost.note).toContain('1 repeat'); // only repeat 2
    lost.commit();
    lost.release(); // repeat 2 is owed again, repeat 1 stays noted
    set(3000);
    expect(send(limiter, same()).note?.split('\n')[0]).toBe(
      'Not sent (flood control): 1 repeat of this error since its previous report.',
    );
  });

  describe('T2: commit after an early release', () => {
    it('a release BEFORE commit is a no-op: the later commit still spends and clears the note', () => {
      const { clock, set } = fakeClock();
      const limiter = createDetectedReportLimiter(clock, { ...limits, perSignature: 1 });
      send(limiter, same());
      send(limiter, same()); // 1 repeat
      set(1000);
      const a = limiter.admit(same());
      a.release();
      a.commit();
      expect(limiter.admit(same()).admitted).toBe(false); // the commit spent the budget
      set(2000);
      // the commit cleared the repeat it noted; only the drop just above is owed
      expect(send(limiter, same()).note?.split('\n')[0]).toBe(
        'Not sent (flood control): 1 repeat of this error since its previous report.',
      );
    });

    it('a commit after commit + release does nothing: the note stays owed and no budget is spent', () => {
      const { clock, set } = fakeClock();
      const limiter = createDetectedReportLimiter(clock, { ...limits, perSignature: 2 });
      send(limiter, same());
      send(limiter, same());
      send(limiter, same()); // 1 repeat
      set(1000);
      const a = limiter.admit(same());
      a.commit();
      a.release();
      a.commit(); // no re-commit
      expect(limiter.admit(same()).admitted).toBe(true); // 1 of 2 spent, not 2
      expect(limiter.admit(same()).note).toContain('1 repeat');
    });
  });

  describe('refused: a detected report the full report queue would not take (R2)', () => {
    it('counts as a drop of its own kind, noted on the next detected report sent, told once', () => {
      const { clock } = fakeClock();
      const onError = vi.fn();
      const limiter = createDetectedReportLimiter(clock, limits, { onError });
      limiter.refused(same());
      limiter.refused(same());
      expect(onError).toHaveBeenCalledTimes(1);
      expect(String(onError.mock.calls[0]?.[0])).toBe(
        'Error: Bugsee flood control: dropping detected reports while the report queue is full. Further drops are counted and noted on the next detected report sent.',
      );
      expect(send(limiter, same()).note).toBe(
        'Not sent (flood control): 2 detected reports since the previous detected report sent.',
      );
      expect(verdictOf(send(limiter, same()))).toEqual({ admitted: true });
    });

    it('is told apart from the other kinds', () => {
      const { clock } = fakeClock();
      const onError = vi.fn();
      const limiter = createDetectedReportLimiter(clock, limits, { onError });
      limiter.refused(same());
      expect(onError.mock.calls.map(([e]) => String(e))).toEqual([
        'Error: Bugsee flood control: dropping detected reports while the report queue is full. Further drops are counted and noted on the next detected report sent.',
      ]);
      expect(send(limiter, same()).note).toBe(
        'Not sent (flood control): 1 detected report since the previous detected report sent.',
      );
    });

    it('a throwing onError does not escape', () => {
      const { clock } = fakeClock();
      const limiter = createDetectedReportLimiter(clock, limits, {
        onError: () => {
          throw new Error('sink');
        },
      });
      expect(() => limiter.refused(same())).not.toThrow();
    });

    it('a refused report that carries N owes them again, with itself: 1 + N', () => {
      const { clock } = fakeClock();
      const limiter = createDetectedReportLimiter(clock, limits);
      limiter.refused(carryFloodNote(same(), 4));
      expect(send(limiter, same()).note).toBe(
        'Not sent (flood control): 5 detected reports since the previous detected report sent.',
      );
    });
  });

  describe('notSent: a decided report that was filtered out (ignored, or vetoed by `before`) and never sent', () => {
    it('owes again what it carried (other reports another client dropped), and nothing for itself', () => {
      const { clock } = fakeClock();
      const onError = vi.fn();
      const limiter = createDetectedReportLimiter(clock, limits, { onError });
      const vetoed = carryFloodNote(same(), 3);
      expect(limiter.admit(vetoed).admitted).toBe(true); // decided, never committed
      limiter.notSent(vetoed);
      limiter.notSent(same()); // carries nothing: nothing owed
      expect(onError).not.toHaveBeenCalled(); // a filter's verdict is the application's: nothing to tell
      expect(send(limiter, same()).note).toBe(
        'Not sent (flood control): 3 detected reports since the previous detected report sent.',
      );
      expect(verdictOf(send(limiter, same()))).toEqual({ admitted: true });
    });

    it('is owed once: a second call for the same report adds nothing', () => {
      const { clock } = fakeClock();
      const limiter = createDetectedReportLimiter(clock, limits);
      const vetoed = carryFloodNote(same(), 2);
      limiter.notSent(vetoed);
      limiter.notSent(vetoed);
      limiter.refused(vetoed); // nor later as a refusal: only the refused report itself
      expect(send(limiter, same()).note).toBe(
        'Not sent (flood control): 3 detected reports since the previous detected report sent.',
      );
    });
  });

  describe("droppedUpstream: reports dropped BEFORE they reached this limiter (a renderer window over main's per-window rate)", () => {
    it('counts them, noted on the next detected report sent, and tells each reason once (not tunable here)', () => {
      const { clock } = fakeClock();
      const onError = vi.fn();
      const limiter = createDetectedReportLimiter(clock, limits, { onError });
      limiter.droppedUpstream(3, 'dropping what a window forwards beyond 10 a minute');
      limiter.droppedUpstream(2, 'dropping what a window forwards beyond 10 a minute');
      limiter.droppedUpstream(0, 'another reason'); // nothing dropped: nothing to tell
      expect(onError.mock.calls.map(([e]) => String(e))).toEqual([
        'Error: Bugsee flood control: dropping what a window forwards beyond 10 a minute. Further drops are counted and noted on the next detected report sent.',
      ]);
      expect(send(limiter, same()).note).toBe(
        'Not sent (flood control): 5 detected reports since the previous detected report sent.',
      );
    });

    it('only a positive whole count is counted, and a huge one is bounded; a throwing onError does not escape', () => {
      const { clock } = fakeClock();
      const limiter = createDetectedReportLimiter(clock, limits, {
        onError: () => {
          throw new Error('sink');
        },
      });
      for (const bogus of [-3, 0, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => limiter.droppedUpstream(bogus, 'r')).not.toThrow();
      }
      limiter.droppedUpstream(1e12, 'r');
      expect(send(limiter, same()).note).toBe(
        'Not sent (flood control): 1000000 detected reports since the previous detected report sent.',
      );
    });
  });

  describe('inheritFloodNote: a copy of the request (an application `before` that returns a new object) keeps its counts', () => {
    it('carries the note count over to the copy (what a forwarding client sends along with it)', () => {
      const { clock } = fakeClock();
      const limiter = createDetectedReportLimiter(clock, { ...limits, perSignature: 1 });
      send(limiter, same());
      send(limiter, same()); // 1 dropped
      const original = request(crashOf('B', 'b', []));
      expect(limiter.admit(original).note).toContain('1 detected report');
      const copy = { ...original };
      expect(floodNoteCount(copy)).toBe(0);
      expect(inheritFloodNote(original, copy)).toBe(copy);
      expect(floodNoteCount(copy)).toBe(1);
    });

    it('a request that carries nothing gives nothing', () => {
      const copy = { ...same() };
      inheritFloodNote(same(), copy);
      expect(floodNoteCount(copy)).toBe(0);
    });
  });

  // One object submitted again: its second submission is a copy flood control writes into, never the first one's object or report.
  describe('resubmissionOf: a copy for a submission of its own', () => {
    it('has a report of its own, equal to the original, and none of its counts', () => {
      const { clock } = fakeClock();
      const limiter = createDetectedReportLimiter(clock, { ...limits, perSignature: 1 });
      send(limiter, same());
      send(limiter, same()); // 1 dropped
      const original = carryFloodNote(request(crashOf('B', 'b', [])), 4);
      limiter.admit(original);
      expect(floodNoteCount(original)).toBe(1);
      const copy = resubmissionOf(original);
      expect(copy).not.toBe(original);
      expect(copy.report).not.toBe(original.report);
      expect(copy).toEqual(original);
      expect(floodNoteCount(copy)).toBe(0);
      expect(floodControlExemption(copy)).toBeUndefined(); // limited, as the original
    });

    // Review on #346: an `after` that edits a list or a nested value of one submission (labels.push, a crash frame) must not reach the
    // other submission of the same object: every nested value the handler can edit is a copy of its own.
    it('shares no nested value with the original: lists, records, the crash, attachment entries, the source', () => {
      const original = request(crashOf('B', 'b', [frame('at b (app.js:2:2)')]));
      Object.assign(original.report, {
        labels: ['a'],
        signatures: ['s'],
        attributes: { nested: { level: 1 } },
        attachments: [{ name: 'x', data: 'd' }],
      });
      const copy = resubmissionOf(original);
      expect(copy).toEqual(original);
      // biome-ignore lint/suspicious/noExplicitAny: walks nested values the report type does not declare
      const r = copy.report as unknown as Record<string, any>;
      r.labels.push('b');
      r.signatures.push('t');
      r.attributes.nested.level = 2;
      r.attachments[0].name = 'y';
      r.crash.exception.frames[0].trace = 'edited';
      (copy.source as unknown as Record<string, unknown>).mechanism = 'edited';
      // biome-ignore lint/suspicious/noExplicitAny: as above
      const o = original.report as unknown as Record<string, any>;
      expect(o.labels).toEqual(['a']);
      expect(o.signatures).toEqual(['s']);
      expect(o.attributes).toEqual({ nested: { level: 1 } });
      expect(o.attachments[0].name).toBe('x');
      expect(o.crash.exception.frames[0].trace).toBe('at b (app.js:2:2)');
      expect(original.source).toMatchObject({ mechanism: 'uncaught' });
    });

    it('keeps what is not a plain list or record as it is (bytes, a class instance)', () => {
      const bytes = new Uint8Array([1, 2]);
      class Box {}
      const box = new Box();
      const original = request(crashOf('B', 'b', []));
      Object.assign(original.report, { attachments: [{ name: 'x', data: bytes }], extra: box });
      const copy = resubmissionOf(original) as unknown as {
        report: { attachments: Array<{ data: unknown }>; extra: unknown };
      };
      expect(copy.report.attachments[0]?.data).toBe(bytes);
      expect(copy.report.extra).toBe(box);
    });

    it('a report that is a class instance is still a report of its own (one level)', () => {
      class Report {
        summary = 'kept';
      }
      const original = {
        ...request(crashOf('B', 'b', [])),
        report: new Report(),
      } as unknown as ReturnType<typeof request>;
      const copy = resubmissionOf(original);
      expect(copy.report).not.toBe(original.report);
      expect(copy.report.summary).toBe('kept');
    });

    it('keeps the exemption mark (what the report IS), and only a marked one gets it', () => {
      const marked = exemptFromFloodControl(request(crashOf('B', 'b', [])));
      expect(floodControlExemption(resubmissionOf(marked))).toBe('marked');
      expect(floodControlExemption(resubmissionOf(request(crashOf('B', 'b', []))))).toBeUndefined();
    });
  });

  it('the default bounds: 5 identical in a burst per 10 minutes; 100 detected reports per hour', () => {
    const { clock, set } = fakeClock();
    const limiter = createDetectedReportLimiter(clock, DETECTED_REPORT_LIMIT_DEFAULTS);
    expect(
      Array.from({ length: 400 }, () => send(limiter, same()).admitted).filter(Boolean),
    ).toHaveLength(5);
    set(599_999);
    expect(send(limiter, same()).admitted).toBe(false);
    set(600_000);
    expect(send(limiter, same()).admitted).toBe(true);
    let admitted = 6;
    for (let i = 0; i < 200; i++) {
      if (send(limiter, request(crashOf('E', `d${i}`, []))).admitted) admitted++;
    }
    expect(admitted).toBe(100);
    set(3_599_999);
    expect(send(limiter, request(crashOf('E', 'late', []))).admitted).toBe(false);
    set(3_600_000); // the first five (at 0) age out of the hour
    expect(send(limiter, request(crashOf('E', 'later', []))).admitted).toBe(true);
  });
});

// Review on #346: Node's fatal latch hands its ONE exemption to the first process-ending report SENT. A first fatal report that the
// application filters (ignoreErrors, `before` -> null) is never committed, so the exemption must stay for the next one.
describe('exemptFromFloodControl(request, onSent): told when the exempt report is COMMITTED, only then', () => {
  const limits = DETECTED_REPORT_LIMIT_DEFAULTS;

  it('admitting the marked report tells nothing; its commit tells once; a repeated commit nothing more', () => {
    const { clock } = fakeClock();
    const limiter = createDetectedReportLimiter(clock, limits);
    const onSent = vi.fn();
    const admission = limiter.admit(exemptFromFloodControl(same(), onSent));
    expect(admission.exemption).toBe('marked');
    expect(onSent).not.toHaveBeenCalled(); // decided, not sent: the application's filters may still drop it
    admission.commit();
    admission.commit();
    expect(onSent).toHaveBeenCalledTimes(1);
  });

  it('with flood control OFF the commit still tells (the exemption is spent by a report sent either way)', () => {
    const { clock } = fakeClock();
    const onSent = vi.fn();
    createDetectedReportLimiter(clock, false)
      .admit(exemptFromFloodControl(same(), onSent))
      .commit();
    expect(onSent).toHaveBeenCalledTimes(1);
  });

  it('a resubmission keeps it; a mark without one commits silently', () => {
    const { clock } = fakeClock();
    const limiter = createDetectedReportLimiter(clock, limits);
    const onSent = vi.fn();
    const copy = resubmissionOf(exemptFromFloodControl(same(), onSent));
    limiter.admit(copy).commit();
    expect(onSent).toHaveBeenCalledTimes(1);
    expect(() => limiter.admit(exemptFromFloodControl(same())).commit()).not.toThrow();
  });
});
