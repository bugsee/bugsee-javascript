import { decodeRequestFromMarker, type ReportingRequest } from '@bugsee/core';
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
