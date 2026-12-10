import {
  type Client,
  createClient,
  createDetectedReportLimiter,
  createReportingRequest,
  DetectionProviderBase,
  decodeRequestFromMarker,
  type ReportingRequest,
  type TriggerPipeline,
} from '@bugsee/core';
import { describe, expect, it } from 'vitest';
import { decodeReport } from './protocol';
import { createElectronRendererReportPipeline } from './renderer-report-pipeline';

// The renderer must FORWARD incidents to
// main, never upload them itself.
const request = (over: Partial<ReportingRequest> = {}): ReportingRequest =>
  ({
    source: { type: 'crash', mechanism: 'uncaught' },
    report: { type: 'crash', summary: 'renderer boom' },
    ...over,
  }) as ReportingRequest;

describe('createElectronRendererReportPipeline', () => {
  const pipeline = (
    over: Partial<Parameters<typeof createElectronRendererReportPipeline>[0]> = {},
  ) => {
    const posted: string[] = [];
    const errors: unknown[] = [];
    const p = createElectronRendererReportPipeline({
      post: (raw) => posted.push(raw),
      canDeliver: () => true,
      wallNow: () => 1234,
      onError: (e) => errors.push(e),
      ...over,
    });
    return { p, posted, errors };
  };

  it('posts the incident as a decodable report message', async () => {
    const { p, posted } = pipeline();
    expect(await p.report(request())).toEqual({ ok: true });
    expect(posted).toHaveLength(1);
    const decoded = decodeReport(posted[0] as string);
    expect(decoded?.report.summary).toBe('renderer boom');
    expect(decoded?.timestamp).toBe(1234);
  });

  // Round 14: a value JSON cannot hold (a handler's cycle or BigInt) made the encoding throw: `{ ok: false }`, the incident never reached
  // main. The encoding is tolerant: the incident is delivered, its crash stripped of its content, the rest as JSON holds it.
  it('delivers a report holding values JSON cannot hold: an unserialisable crash stripped, the rest kept', async () => {
    const { p, posted, errors } = pipeline();
    const crash: Record<string, unknown> = {
      exception_type: 'error',
      ndkCrash: false,
      handled: false,
      exception: { name: 'E', reason: 'SECRET', frames: [{ trace: 'at f', user: true }] },
    };
    crash.fiber = crash;
    const report = { type: 'crash', summary: 'renderer boom', crash, extra: BigInt(1) };
    expect(await p.report(request({ report } as unknown as Partial<ReportingRequest>))).toEqual({
      ok: true,
    });
    expect(errors).toEqual([]);
    const decoded = decodeReport(posted[0] as string);
    expect(decoded?.report.summary).toBe('renderer boom');
    expect(decoded?.report.crash).toEqual({
      exception_type: 'error',
      ndkCrash: false,
      handled: false,
      exception: { name: 'E', frames: [{ trace: 'at f', user: true }] },
    });
    expect(posted[0]).not.toContain('SECRET');
  });

  it('carries binary user attachments across the JSON hop (base64), restorable on the main side', async () => {
    const { p, posted } = pipeline();
    const bytes = new Uint8Array([1, 2, 3, 250]);
    await p.report(
      request({
        report: { type: 'crash', summary: 's', userAttachments: [{ name: 'bin', data: bytes }] },
      } as Partial<ReportingRequest>),
    );
    const decoded = decodeReport(posted[0] as string);
    const restored = decodeRequestFromMarker(
      { source: decoded?.source, report: decoded?.report } as unknown as ReportingRequest,
      () => undefined,
    );
    expect(restored.report.userAttachments?.[0]?.data).toEqual(bytes);
  });

  it("sends how many drops the report's flood-control note reports, so main can keep them owed if it drops the report", () => {
    const limiter = createDetectedReportLimiter(
      { wallNow: () => 0, monotonicNow: () => 0 },
      { perSignature: 1, perSignatureWindowMs: 1000, maxReports: 100, maxReportsWindowMs: 1000 },
    );
    const make = (summary: string) =>
      createReportingRequest({
        source: { type: 'error', mechanism: 'unhandledrejection' },
        summary,
      });
    for (let i = 0; i < 4; i++) {
      const decision = limiter.admit(make('same'));
      if (decision.admitted) decision.commit();
    } // 1 sent, 3 dropped
    const carrier = make('carrier');
    limiter.admit(carrier).commit();
    const { p, posted } = pipeline();
    void p.report(carrier);
    void p.report(make('no note'));
    expect(decodeReport(posted[0] as string)?.floodNoted).toBe(3);
    expect(decodeReport(posted[1] as string)?.floodNoted).toBeUndefined();
  });

  it('PRESERVES the mechanism — the attribution main must not re-file away', () => {
    const { p, posted } = pipeline();
    void p.report(request({ source: { type: 'crash', mechanism: 'unhandledrejection' } } as never));
    expect(decodeReport(posted[0] as string)?.source.mechanism).toBe('unhandledrejection');
  });

  it('never posts anything resembling a capture entry', () => {
    // An incident forwarded as an `entry` lands in main's capture store and yields a
    // second, array-shaped crash.json that pollutes every later bundle for the rolling window.
    const { p, posted } = pipeline();
    void p.report(request());
    const parsed = JSON.parse(posted[0] as string) as { k: string; t?: unknown };
    expect(parsed.k).toBe('report');
    expect(parsed.t).toBeUndefined();
  });

  describe('before the handshake', () => {
    const timers = () => {
      const pending: Array<{ fn: () => void; ms: number; h: number }> = [];
      const cleared: unknown[] = [];
      return {
        pending,
        cleared,
        setTimer: (fn: () => void, ms: number) => {
          const h = pending.length + 1;
          pending.push({ fn, ms, h });
          return h;
        },
        clearTimer: (h: unknown) => {
          cleared.push(h);
        },
      };
    };

    it('HOLDS the incident (posts nothing) and delivers it on flush once the handshake is done', async () => {
      let ready = false;
      const t = timers();
      const { p, posted } = pipeline({ canDeliver: () => ready, ...t });
      const pending = p.report(request());
      expect(posted).toEqual([]);
      ready = true;
      p.flush();
      expect(await pending).toEqual({ ok: true });
      expect(posted).toHaveLength(1);
      expect(decodeReport(posted[0] as string)?.report.summary).toBe('renderer boom');
      expect(t.cleared).toEqual([1]); // the timeout is disarmed
    });

    it('flushes several held incidents in order, arming ONE timer', async () => {
      const t = timers();
      const { p, posted } = pipeline({ canDeliver: () => false, ...t });
      const a = p.report(request({ report: { type: 'crash', summary: 'a' } } as never));
      const b = p.report(request({ report: { type: 'crash', summary: 'b' } } as never));
      expect(t.pending).toHaveLength(1);
      expect(t.pending[0]?.ms).toBe(10_000);
      p.flush();
      expect(await Promise.all([a, b])).toEqual([{ ok: true }, { ok: true }]);
      expect(posted.map((r) => decodeReport(r)?.report.summary)).toEqual(['a', 'b']);
    });

    it('a flush with nothing held is a no-op', () => {
      const t = timers();
      const { p, posted } = pipeline({ ...t });
      p.flush();
      expect(posted).toEqual([]);
      expect(t.cleared).toEqual([]);
    });

    it('resolves { ok: false } and reports through onError when the handshake never comes', async () => {
      const t = timers();
      const { p, posted, errors } = pipeline({
        canDeliver: () => false,
        handshakeTimeoutMs: 50,
        ...t,
      });
      const a = p.report(request());
      const b = p.report(request());
      expect(t.pending[0]?.ms).toBe(50);
      t.pending[0]?.fn();
      expect(await Promise.all([a, b])).toEqual([{ ok: false }, { ok: false }]);
      expect(posted).toEqual([]);
      expect(String(errors[0])).toMatch(/no session handshake .* within 50 ms; 2 incident/);
      expect(String(errors[0])).toContain('@bugsee/electron/preload');
      // a later flush has nothing left to send; a new incident re-arms the timer
      p.flush();
      expect(posted).toEqual([]);
      void p.report(request());
      expect(t.pending).toHaveLength(2);
    });

    it('bounds the hold: beyond maxQueued the incident fails at once (default 10)', async () => {
      const t = timers();
      const { p, posted } = pipeline({ canDeliver: () => false, maxQueued: 1, ...t });
      void p.report(request());
      expect(await p.report(request())).toEqual({ ok: false });
      expect(posted).toEqual([]);
      const d = pipeline({ canDeliver: () => false, ...timers() });
      const results = Array.from({ length: 10 }, () => d.p.report(request()));
      expect(await d.p.report(request())).toEqual({ ok: false });
      d.p.flush();
      expect((await Promise.all(results)).every((r) => r.ok)).toBe(true);
    });

    it('accepts() says whether an incident submitted NOW would be held or delivered, not failed as over the hold', () => {
      let ready = false;
      const { p } = pipeline({ canDeliver: () => ready, maxQueued: 2, ...timers() });
      expect(p.accepts()).toBe(true);
      void p.report(request());
      expect(p.accepts()).toBe(true);
      void p.report(request());
      expect(p.accepts()).toBe(false); // the hold is full: the next one would fail at once
      ready = true;
      expect(p.accepts()).toBe(true); // delivered at once, whatever is held
      p.flush();
      ready = false;
      expect(p.accepts()).toBe(true); // flushed: the hold is empty again
    });

    it('through a real renderer client: a detected incident over the full hold is not committed but counted, and noted on the next one sent', async () => {
      class Detector extends DetectionProviderBase {
        readonly name = 'test-detector';
        protected onStart(_client: Client): void {}
        fire(summary: string): boolean {
          return this.handleReportingRequest(
            createReportingRequest({
              source: { type: 'error', mechanism: 'unhandledrejection' },
              summary,
            }),
          );
        }
      }
      let ready = false;
      const { p, posted } = pipeline({ canDeliver: () => ready, maxQueued: 2, ...timers() });
      const client = createClient({
        uploadPipeline: {
          enqueue: async () => ({ ok: true }),
          flush: async () => true,
          drop: () => {},
        },
        appToken: 'tok',
        getEnvironment: () => ({
          platform: { type: 'web', version: '1' },
          runtime: { type: 'electron-renderer', version: '' },
          sdk: { version: '0', type: 'javascript' },
        }),
        triggerPipeline: p as unknown as TriggerPipeline,
      });
      const detector = new Detector();
      client.addDetectionProvider(detector);
      client.launch();
      expect(detector.fire('a')).toBe(true);
      expect(detector.fire('b')).toBe(true);
      expect(detector.fire('c')).toBe(false); // the hold is full: refused, counted
      ready = true;
      p.flush();
      expect(detector.fire('d')).toBe(true);
      expect(posted.map((raw) => decodeReport(raw)?.report.description)).toEqual([
        undefined,
        undefined,
        'Not sent (flood control): 1 detected report since the previous detected report sent.',
      ]);
      await client.stop();
    });

    // The hold reads the count when it finally posts: a detector firing ONE object twice before the handshake must not have the second
    // admission overwrite the first's count (or append its note to the first's description).
    it('through a real renderer client: one object fired twice and held posts each submission with its own note and count', async () => {
      const same = createReportingRequest({
        source: { type: 'error', mechanism: 'unhandledrejection' },
        summary: 'twice',
      });
      class Detector extends DetectionProviderBase {
        readonly name = 'test-detector';
        protected onStart(_client: Client): void {}
        fire(request: ReportingRequest): boolean {
          return this.handleReportingRequest(request);
        }
      }
      const other = (summary: string) =>
        createReportingRequest({
          source: { type: 'error', mechanism: 'unhandledrejection' },
          summary,
        });
      let ready = false;
      const { p, posted } = pipeline({ canDeliver: () => ready, maxQueued: 10, ...timers() });
      const client = createClient({
        uploadPipeline: {
          enqueue: async () => ({ ok: true }),
          flush: async () => true,
          drop: () => {},
        },
        appToken: 'tok',
        getEnvironment: () => ({
          platform: { type: 'web', version: '1' },
          runtime: { type: 'electron-renderer', version: '' },
          sdk: { version: '0', type: 'javascript' },
        }),
        triggerPipeline: p as unknown as TriggerPipeline,
        detectedReportLimit: { perSignature: 2 },
      });
      const detector = new Detector();
      client.addDetectionProvider(detector);
      client.launch();
      for (let i = 0; i < 3; i++) detector.fire(other('flood')); // the third is dropped: 1 owed
      detector.fire(same);
      detector.fire(other('flood'));
      detector.fire(other('flood')); // 2 owed
      detector.fire(same);
      ready = true;
      p.flush();
      const mine = posted
        .map((raw) => decodeReport(raw))
        .filter((d) => d?.report.summary === 'twice');
      expect(mine.map((d) => d?.floodNoted)).toEqual([1, 2]);
      expect(mine.map((d) => d?.report.description)).toEqual([
        'Not sent (flood control): 1 detected report since the previous detected report sent.',
        'Not sent (flood control): 2 detected reports since the previous detected report sent.',
      ]);
      await client.stop();
    });

    it('reports an over-cap drop through onError immediately, even if the handshake then succeeds', async () => {
      const t = timers();
      const { p, errors } = pipeline({ canDeliver: () => false, maxQueued: 1, ...t });
      const a = p.report(request());
      expect(await p.report(request())).toEqual({ ok: false });
      expect(String(errors[0])).toContain(
        'more than 1 incidents reported before the session handshake',
      );
      p.flush();
      expect(await a).toEqual({ ok: true });
      expect(errors).toHaveLength(1);
    });

    it('a throwing onError never strands held incidents (timeout path)', async () => {
      const t = timers();
      const { p } = pipeline({
        canDeliver: () => false,
        onError: () => {
          throw new Error('sink');
        },
        ...t,
      });
      const a = p.report(request());
      t.pending[0]?.fn();
      expect(await a).toEqual({ ok: false });
    });

    it('a throwing onError never aborts a flush: later incidents still settle', async () => {
      const t = timers();
      let n = 0;
      const { p } = pipeline({
        canDeliver: () => false,
        post: () => {
          if (n++ === 0) {
            throw new Error('first fails');
          }
        },
        onError: () => {
          throw new Error('sink');
        },
        ...t,
      });
      const a = p.report(request());
      const b = p.report(request());
      p.flush();
      expect(await Promise.all([a, b])).toEqual([{ ok: false }, { ok: true }]);
    });

    it('abandon fails every held incident at once, silently, and disarms the timer', async () => {
      const t = timers();
      const { p, posted, errors } = pipeline({ canDeliver: () => false, ...t });
      const a = p.report(request());
      const b = p.report(request());
      p.abandon();
      expect(await Promise.all([a, b])).toEqual([{ ok: false }, { ok: false }]);
      expect(t.cleared).toEqual([1]);
      expect(posted).toEqual([]);
      expect(errors).toEqual([]);
    });

    it('an abandon() triggered mid-flush (host onError stops the client) fails the remaining incidents unposted', async () => {
      const t = timers();
      let api: ReturnType<typeof pipeline>['p'] | undefined;
      let n = 0;
      const posts: string[] = [];
      const made = pipeline({
        canDeliver: () => false,
        post: (raw) => {
          if (n++ === 0) {
            throw new Error('first fails');
          }
          posts.push(raw);
        },
        onError: () => api?.abandon(),
        ...t,
      });
      api = made.p;
      const a = made.p.report(request());
      const b = made.p.report(request());
      made.p.flush();
      expect(await Promise.all([a, b])).toEqual([{ ok: false }, { ok: false }]);
      expect(posts).toEqual([]);
    });

    it('a report that arrives AFTER abandon (a logged one the core held for a task) fails at once instead of waiting out the handshake', async () => {
      const t = timers();
      const { p, posted, errors } = pipeline({ canDeliver: () => false, ...t });
      p.abandon();
      expect(await p.report(request())).toEqual({ ok: false });
      expect(t.pending).toEqual([]); // no handshake timer was armed for it
      expect(posted).toEqual([]);
      expect(errors).toEqual([]);
    });

    it('a report after abandon is still posted when the session is live', async () => {
      const { p, posted } = pipeline({ canDeliver: () => true });
      p.abandon();
      expect(await p.report(request())).toEqual({ ok: true });
      expect(posted).toHaveLength(1);
    });

    it('abandon with nothing held is a no-op', () => {
      const t = timers();
      const { p } = pipeline({ ...t });
      p.abandon();
      expect(t.cleared).toEqual([]);
    });

    it('uses real timers by default and a flush clears the default timer', async () => {
      let ready = false;
      const errs: unknown[] = [];
      const { p, posted } = pipeline({
        canDeliver: () => ready,
        handshakeTimeoutMs: 10,
        onError: (e) => errs.push(e),
      });
      const pending = p.report(request());
      ready = true;
      p.flush();
      expect(await pending).toEqual({ ok: true });
      expect(posted).toHaveLength(1);
      await new Promise((r) => setTimeout(r, 40)); // a cleared default timer must not fire later
      expect(errs).toEqual([]);
    });

    it('the default timer expires the hold', async () => {
      const { p, errors } = pipeline({ canDeliver: () => false, handshakeTimeoutMs: 5 });
      expect(await p.report(request())).toEqual({ ok: false });
      expect(errors).toHaveLength(1);
    });

    it('a throwing post on flush resolves { ok: false } and reaches onError', async () => {
      const t = timers();
      const { p, errors } = pipeline({
        canDeliver: () => false,
        post: () => {
          throw new Error('bridge gone');
        },
        ...t,
      });
      const pending = p.report(request());
      p.flush();
      expect(await pending).toEqual({ ok: false });
      expect(String(errors[0])).toContain('bridge gone');
    });
  });

  it('contains a throwing post: reports failure, never propagates into the host', async () => {
    const { p, errors } = pipeline({
      post: () => {
        throw new Error('bridge gone');
      },
    });
    await expect(p.report(request())).resolves.toEqual({ ok: false });
    expect(String(errors[0])).toContain('bridge gone');
  });
});
