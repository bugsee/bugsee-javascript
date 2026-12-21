import type { NetworkSource } from '@bugsee/capture';
import type { Client, Clock, ReportingRequest } from '@bugsee/core';
import { createMultiKeyEmitter } from '@bugsee/core';
import type { NetworkEvent, NetworkStage } from '@bugsee/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { CspViolationDetail } from './csp-violation-source';
import type { NavigationErrorDetail } from './navigation-api-source';
import type { BrowserReportDetail } from './reporting-observer-source';
import {
  createBrowserReportErrorProvider,
  createCspViolationReportProvider,
  createNavigationErrorReportProvider,
  createResourceErrorReportProvider,
  createSignalReportProvider,
  DetectSignalOption,
  SIGNAL_REPORT_OPTION_DEFINITIONS,
  withActivationReplay,
} from './signal-reports';

const clockAt = (t = { now: 0 }): Clock => ({ wallNow: () => 0, monotonicNow: () => t.now });
const run = (
  provider: ReturnType<typeof createSignalReportProvider>,
  answer: boolean | undefined = undefined,
) => {
  const report = vi.fn<(r: ReportingRequest) => boolean | undefined>(() => answer);
  provider.start({} as Client, report);
  return report;
};
const req = (report: { mock: { calls: unknown[][] } }, n = 0) =>
  report.mock.calls[n]?.[0] as ReportingRequest;
const crashOf = (r: ReportingRequest) =>
  (r as unknown as { report: { crash?: unknown } }).report.crash;

const navSource = () =>
  createMultiKeyEmitter<{ error: NavigationErrorDetail; activation: never }>();
const nav = (over: Partial<NavigationErrorDetail> = {}): NavigationErrorDetail => ({
  destination: 'https://app.example.com/orders/12345?token=SECRET',
  errorName: 'TypeError',
  message: 'handler failed for alice@example.com',
  ...over,
});

describe('options', () => {
  it('declares four boolean options, all OFF by default, under their friendly names', () => {
    expect(SIGNAL_REPORT_OPTION_DEFINITIONS.map((d) => [d.friendly, d.key, d.default])).toEqual([
      ['detectNavigationErrors', DetectSignalOption.NavigationErrors, false],
      ['detectResourceErrors', DetectSignalOption.ResourceErrors, false],
      ['detectCspViolations', DetectSignalOption.CspViolations, false],
      ['detectBrowserReports', DetectSignalOption.BrowserReports, false],
    ]);
  });
});

describe('createSignalReportProvider (the generic hook)', () => {
  const spec = (over = {}) => {
    const source = createMultiKeyEmitter<{ s: string }>();
    return {
      source,
      spec: {
        name: 'x',
        controllingOption: 'opt',
        subscribe: (l: (d: string) => void) => source.on('s', l),
        describe: (d: string) => ({
          key: d,
          name: 'N',
          domain: 'N::d',
          summary: `sum ${d}`,
          label: d,
          severity: 'low' as const,
          attributes: { a: 1 },
        }),
        ...over,
      },
    };
  };

  it('exposes name and controllingOption, builds an error/programmatic report with crash + attributes', () => {
    const { source, spec: s } = spec();
    const provider = createSignalReportProvider(s);
    expect(provider.name).toBe('x');
    expect(provider.controllingOption).toBe('opt');
    const report = run(provider);
    source.emit('s', 'one');
    const r = req(report);
    expect(r.source).toEqual({ type: 'error', mechanism: 'programmatic' });
    expect(r.report.summary).toBe('sum one');
    expect(r.report.severity).toBe('low');
    expect(r.report.attributes.a).toBe(1);
    expect(crashOf(r)).toEqual({
      exception_type: 'error',
      ndkCrash: false,
      handled: true,
      exception: {
        name: 'N',
        reason: 'sum one',
        domain: 'N::d',
        frames: [{ trace: 'N.one', user: false }],
      },
    });
    expect(r.report.description).toBe('');
  });

  it('a describe() of undefined is not report-worthy', () => {
    const { source, spec: s } = spec({ describe: () => undefined });
    const report = run(createSignalReportProvider(s));
    source.emit('s', 'one');
    expect(report).not.toHaveBeenCalled();
  });

  it('reports a key once per session; a different key reports', () => {
    const { source, spec: s } = spec();
    const report = run(createSignalReportProvider(s));
    source.emit('s', 'one');
    source.emit('s', 'one');
    source.emit('s', 'two');
    expect(report).toHaveBeenCalledTimes(2);
  });

  it('a report without attributes gets none added', () => {
    const { source, spec: s } = spec({
      describe: (d: string) => ({
        key: d,
        name: 'N',
        domain: 'D',
        summary: 's',
        label: 'l',
        severity: 'low',
      }),
    });
    const report = run(createSignalReportProvider(s));
    source.emit('s', 'one');
    expect(req(report).report.attributes).toEqual({});
  });

  it('is bounded: past maxKeys, unseen keys are dropped', () => {
    const { source, spec: s } = spec({ maxKeys: 2 });
    const report = run(createSignalReportProvider(s));
    for (const k of ['a', 'b', 'c']) source.emit('s', k);
    expect(report).toHaveBeenCalledTimes(2);
  });

  it('rate limits distinct keys (default 10 per minute) and reopens after the window', () => {
    const t = { now: 0 };
    const { source, spec: s } = spec({ clock: clockAt(t) });
    const report = run(createSignalReportProvider(s));
    for (let i = 0; i < 15; i++) source.emit('s', `k${i}`);
    expect(report).toHaveBeenCalledTimes(10);
    t.now = 61_000;
    source.emit('s', 'later');
    expect(report).toHaveBeenCalledTimes(11);
  });

  it('honours a custom rate limit', () => {
    const { source, spec: s } = spec({ rateLimit: { limit: 1, windowMs: 1000 } });
    const report = run(createSignalReportProvider(s));
    source.emit('s', 'a');
    source.emit('s', 'b');
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('a report the client DROPPED is held for a minute, spends no limiter slot, then retried', () => {
    const t = { now: 0 };
    const { source, spec: s } = spec({
      clock: clockAt(t),
      rateLimit: { limit: 1, windowMs: 1000 },
    });
    const report = run(createSignalReportProvider(s), false);
    source.emit('s', 'a');
    source.emit('s', 'a'); // held
    expect(report).toHaveBeenCalledTimes(1);
    source.emit('s', 'b'); // the limiter slot was never spent by the drop
    expect(report).toHaveBeenCalledTimes(2);
    t.now = 59_000;
    source.emit('s', 'a');
    expect(report).toHaveBeenCalledTimes(2);
    t.now = 60_000;
    source.emit('s', 'a'); // the hold lasts a full minute from the drop at 0
    expect(report).toHaveBeenCalledTimes(3);
    t.now = 61_000;
    source.emit('s', 'a'); // hold renewed at 60 000, so held again
    expect(report).toHaveBeenCalledTimes(3);
    t.now = 121_000;
    source.emit('s', 'a'); // hold over
    expect(report).toHaveBeenCalledTimes(4);
  });

  it('bounds the hold map: the oldest hold goes first', () => {
    const t = { now: 0 };
    const { source, spec: s } = spec({
      clock: clockAt(t),
      maxKeys: 2,
      rateLimit: { limit: 100, windowMs: 1000 },
    });
    const report = run(createSignalReportProvider(s), false);
    for (const k of ['a', 'b', 'c']) source.emit('s', k);
    expect(report).toHaveBeenCalledTimes(3);
    source.emit('s', 'a'); // its hold was evicted by 'c'
    expect(report).toHaveBeenCalledTimes(4);
    source.emit('s', 'c'); // still held
    expect(report).toHaveBeenCalledTimes(4);
  });

  it('a renewed hold moves to the END of the eviction order', () => {
    const t = { now: 0 };
    const { source, spec: s } = spec({
      clock: clockAt(t),
      maxKeys: 4,
      rateLimit: { limit: 100, windowMs: 1000 },
    });
    const report = run(createSignalReportProvider(s), false);
    source.emit('s', 'a'); // held until 60 000
    t.now = 1000;
    source.emit('s', 'b');
    source.emit('s', 'c');
    t.now = 60_500;
    source.emit('s', 'a'); // hold over: dropped again, renewed (now the newest hold)
    expect(report).toHaveBeenCalledTimes(4);
    source.emit('s', 'd'); // holds: b, c, a, d (full)
    source.emit('s', 'e'); // the oldest hold goes: b, not the renewed a
    expect(report).toHaveBeenCalledTimes(6);
    source.emit('s', 'a');
    expect(report).toHaveBeenCalledTimes(6); // still held
  });

  it('stop() unsubscribes and forgets the keys; a throwing describe never escapes the source', () => {
    const { source, spec: s } = spec();
    const provider = createSignalReportProvider(s);
    const report = run(provider);
    source.emit('s', 'a');
    provider.stop();
    source.emit('s', 'b');
    expect(report).toHaveBeenCalledTimes(1);
    // restarted: the keys (reported and held) were forgotten
    const again = run(provider, false);
    source.emit('s', 'a');
    source.emit('s', 'a');
    expect(again).toHaveBeenCalledTimes(1); // reported once, then held
    provider.stop();
    const fresh = run(provider);
    source.emit('s', 'a');
    expect(fresh).toHaveBeenCalledTimes(1); // the hold was cleared too
    const boom = spec({
      describe: () => {
        throw new Error('x');
      },
    });
    run(createSignalReportProvider(boom.spec));
    expect(() => boom.source.emit('s', 'a')).not.toThrow();
  });
});

describe('navigation errors', () => {
  it('is named and gated by detectNavigationErrors', () => {
    const p = createNavigationErrorReportProvider(navSource());
    expect(p.name).toBe('navigation-error-report');
    expect(p.controllingOption).toBe(DetectSignalOption.NavigationErrors);
  });

  it('files a medium error with a templated destination and no query, id or e-mail', () => {
    const source = navSource();
    const report = run(createNavigationErrorReportProvider(source));
    source.emit('error', nav());
    const r = req(report);
    expect(r.report.summary).toBe('Navigation failed: TypeError: handler failed for <redacted>');
    expect(r.report.severity).toBe('medium');
    expect(r.report.attributes).toEqual({
      error_name: 'TypeError',
      navigation_destination: 'https://app.example.com/orders/{id}',
    });
    expect(crashOf(r)).toMatchObject({
      exception: {
        name: 'NavigationError',
        domain: 'NavigationError::TypeError',
        frames: [{ trace: 'NavigationError.TypeError https://app.example.com/orders/{id}' }],
      },
    });
    expect(JSON.stringify(r)).not.toMatch(/SECRET|alice@|12345/);
  });

  it('collapses destinations that differ only by id; omits what is unknown', () => {
    const source = navSource();
    const report = run(createNavigationErrorReportProvider(source));
    source.emit('error', nav({ message: '' }));
    source.emit('error', nav({ message: '', destination: 'https://app.example.com/orders/999' }));
    expect(report).toHaveBeenCalledTimes(1);
    source.emit('error', nav({ message: '', destination: '' }));
    const r = req(report, 1);
    expect(r.report.summary).toBe('Navigation failed: TypeError');
    expect(r.report.attributes).toEqual({ error_name: 'TypeError' });
  });
});

describe('de-duplication keys keep every distinguishing part', () => {
  it('navigation: same destination, different error class', () => {
    const source = navSource();
    const report = run(createNavigationErrorReportProvider(source));
    source.emit('error', nav());
    source.emit('error', nav({ errorName: 'RangeError' }));
    expect(report).toHaveBeenCalledTimes(2);
  });

  it('resource: same kind, different templated url', () => {
    const source = createMultiKeyEmitter<Record<NetworkStage, NetworkEvent>>();
    const report = run(createResourceErrorReportProvider(source));
    const e = { id: 'r', customError: 'img load failed' } as NetworkEvent;
    source.emit('error', { ...e, url: 'https://cdn.example.com/a.png' });
    source.emit('error', { ...e, url: 'https://cdn.example.com/b.png' });
    expect(report).toHaveBeenCalledTimes(2);
  });

  it('csp: same directive and blocked url, different source file', () => {
    const source = createMultiKeyEmitter<{ violation: CspViolationDetail }>();
    const report = run(createCspViolationReportProvider(source));
    const v = {
      effectiveDirective: 'img-src',
      blockedURI: 'inline',
      disposition: 'enforce',
      sourceFile: 'https://a.example.com/a.js',
      lineNumber: 1,
      columnNumber: 1,
      statusCode: 200,
    };
    source.emit('violation', v);
    source.emit('violation', { ...v, sourceFile: 'https://a.example.com/b.js' });
    expect(report).toHaveBeenCalledTimes(2);
  });

  it('browser report: same message, different id; same message and id, different file', () => {
    const source = createMultiKeyEmitter<{ report: BrowserReportDetail }>();
    const report = run(createBrowserReportErrorProvider(source));
    const r: BrowserReportDetail = {
      type: 'deprecation',
      id: 'A',
      message: 'm',
      sourceFile: 'https://a.example.com/a.js',
      lineNumber: 0,
      columnNumber: 0,
      anticipatedRemoval: '',
    };
    source.emit('report', r);
    source.emit('report', { ...r, id: 'B' });
    source.emit('report', { ...r, sourceFile: 'https://a.example.com/b.js' });
    source.emit('report', { ...r, type: 'intervention' });
    expect(report).toHaveBeenCalledTimes(4);
  });
});

describe('free text', () => {
  it('is clipped to 200 characters', () => {
    const source = navSource();
    const report = run(createNavigationErrorReportProvider(source));
    source.emit('error', nav({ message: 'x'.repeat(500) }));
    expect(req(report).report.summary).toBe(`Navigation failed: TypeError: ${'x'.repeat(200)}`);
  });
});

describe('resource errors', () => {
  const src = () => createMultiKeyEmitter<Record<NetworkStage, NetworkEvent>>();
  const ev = (over: Partial<NetworkEvent> = {}): NetworkEvent => ({
    timestamp: 1,
    id: 'r1',
    sequence: 'r1',
    mechanism: 'fetch',
    url: 'https://cdn.example.com/img/12345.png?sig=SECRET',
    method: 'GET',
    type: 'error',
    customError: 'img load failed',
    ...over,
  });

  it('is named and gated by detectResourceErrors', () => {
    const p = createResourceErrorReportProvider(src());
    expect(p.name).toBe('resource-error-report');
    expect(p.controllingOption).toBe(DetectSignalOption.ResourceErrors);
  });

  it('reports the error stage only, with kind, templated url and status', () => {
    const source = src();
    const report = run(createResourceErrorReportProvider(source));
    source.emit('before', ev({ type: 'before' }));
    expect(report).not.toHaveBeenCalled();
    source.emit('error', ev({ status: 404 }));
    const r = req(report);
    expect(r.report.summary).toBe('img load failed (HTTP 404)');
    expect(r.report.severity).toBe('medium');
    expect(r.report.attributes).toEqual({
      resource_kind: 'img',
      resource_url: 'https://cdn.example.com/img/{id}.png',
      resource_status: 404,
    });
    expect(crashOf(r)).toMatchObject({
      exception: { name: 'ResourceError', domain: 'ResourceError::img' },
    });
    expect(JSON.stringify(r)).not.toMatch(/SECRET|12345/);
    expect(crashOf(r)).toMatchObject({
      exception: { frames: [{ trace: 'ResourceError.img https://cdn.example.com/img/{id}.png' }] },
    });
  });

  it('one broken image in a list is one issue; a different kind of the same url is another', () => {
    const source = src();
    const report = run(createResourceErrorReportProvider(source));
    source.emit('error', ev());
    source.emit('error', ev({ url: 'https://cdn.example.com/img/777.png' }));
    expect(report).toHaveBeenCalledTimes(1);
    source.emit('error', ev({ customError: 'script load failed' }));
    expect(report).toHaveBeenCalledTimes(2);
  });

  it('a font failure has no url or status; a missing customError is kind "resource"', () => {
    const source = src();
    const report = run(createResourceErrorReportProvider(source));
    source.emit('error', ev({ url: '', customError: 'font load failed' }));
    expect(req(report).report.attributes).toEqual({ resource_kind: 'font' });
    expect(req(report).report.summary).toBe('font load failed');
    const { customError: _drop, url: _u, ...bare } = ev();
    source.emit('error', bare as NetworkEvent);
    expect(req(report, 1).report.summary).toBe('resource load failed');
  });
});

describe('withActivationReplay', () => {
  it('gives a subscriber the live events AND what activation already replayed (as error events)', () => {
    const live = createMultiKeyEmitter<Record<NetworkStage, NetworkEvent>>();
    const old = {
      id: 'old',
      url: 'https://x.test/a.png',
      customError: 'img load failed',
    } as NetworkEvent;
    const wrapped = withActivationReplay(live as NetworkSource, () => [old]);
    const seen: Array<[string, string]> = [];
    const off = wrapped.onAny((stage, e) => seen.push([stage, e.id]));
    expect(seen).toEqual([['error', 'old']]);
    live.emit('error', { id: 'new' } as NetworkEvent);
    expect(seen.at(-1)).toEqual(['error', 'new']);
    off();
    live.emit('error', { id: 'later' } as NetworkEvent);
    expect(seen).toHaveLength(2);
  });
});

describe('CSP violations', () => {
  const src = () => createMultiKeyEmitter<{ violation: CspViolationDetail }>();
  const csp = (over: Partial<CspViolationDetail> = {}): CspViolationDetail => ({
    effectiveDirective: 'script-src-elem',
    blockedURI: 'https://evil.example.com/x/12345.js?k=SECRET',
    disposition: 'enforce',
    sourceFile: 'https://app.example.com/main.js',
    lineNumber: 3,
    columnNumber: 4,
    statusCode: 200,
    ...over,
  });

  it('is named and gated by detectCspViolations', () => {
    const p = createCspViolationReportProvider(src());
    expect(p.name).toBe('csp-violation-report');
    expect(p.controllingOption).toBe(DetectSignalOption.CspViolations);
  });

  it('reports an enforced violation with the blocked url templated', () => {
    const source = src();
    const report = run(createCspViolationReportProvider(source));
    source.emit('violation', csp());
    const r = req(report);
    expect(r.report.summary).toBe(
      'Content Security Policy blocked script-src-elem: https://evil.example.com/x/{id}.js',
    );
    expect(r.report.attributes).toEqual({
      csp_directive: 'script-src-elem',
      csp_blocked: 'https://evil.example.com/x/{id}.js',
      csp_source_file: 'https://app.example.com/main.js',
    });
    expect(crashOf(r)).toMatchObject({
      exception: { name: 'CspViolation', domain: 'CspViolation::script-src-elem' },
    });
    expect(JSON.stringify(r)).not.toMatch(/SECRET|12345/);
    expect(r.report.severity).toBe('medium');
    expect(crashOf(r)).toMatchObject({
      exception: {
        frames: [{ trace: 'CspViolation.script-src-elem https://evil.example.com/x/{id}.js' }],
      },
    });
  });

  it('templates the source file and one blocked url with different cache-busters is one issue', () => {
    const source = src();
    const report = run(createCspViolationReportProvider(source));
    source.emit('violation', csp({ sourceFile: 'https://app.example.com/a/12345.js?v=1' }));
    source.emit(
      'violation',
      csp({
        blockedURI: 'https://evil.example.com/x/12345.js?k=OTHER',
        sourceFile: 'https://app.example.com/a/12345.js?v=2',
        lineNumber: 99,
      }),
    );
    expect(report).toHaveBeenCalledTimes(1);
    expect(req(report).report.attributes.csp_source_file).toBe('https://app.example.com/a/{id}.js');
  });

  it('keeps a keyword as is, omits an unknown file, and does not report a report-only policy', () => {
    const source = src();
    const report = run(createCspViolationReportProvider(source));
    source.emit('violation', csp({ disposition: 'report' }));
    expect(report).not.toHaveBeenCalled();
    source.emit('violation', csp({ blockedURI: 'inline', sourceFile: '' }));
    expect(req(report).report.attributes).toEqual({
      csp_directive: 'script-src-elem',
      csp_blocked: 'inline',
    });
    source.emit('violation', csp({ blockedURI: '', sourceFile: '', lineNumber: 9 }));
    expect(req(report, 1).report.summary).toBe('Content Security Policy blocked script-src-elem');
    expect(req(report, 1).report.attributes).toEqual({ csp_directive: 'script-src-elem' });
  });

  it('the same violation reports once', () => {
    const source = src();
    const report = run(createCspViolationReportProvider(source));
    source.emit('violation', csp());
    source.emit('violation', csp());
    expect(report).toHaveBeenCalledTimes(1);
  });
});

describe('browser reports', () => {
  const src = () => createMultiKeyEmitter<{ report: BrowserReportDetail }>();
  const rep = (over: Partial<BrowserReportDetail> = {}): BrowserReportDetail => ({
    type: 'deprecation',
    id: 'PrefixedFullscreen',
    message: 'Prefixed fullscreen is deprecated, contact bob@example.com',
    sourceFile: 'https://app.example.com/a/12345.js',
    lineNumber: 1,
    columnNumber: 2,
    anticipatedRemoval: '',
    ...over,
  });

  it('is named and gated by detectBrowserReports', () => {
    const p = createBrowserReportErrorProvider(src());
    expect(p.name).toBe('browser-report-error');
    expect(p.controllingOption).toBe(DetectSignalOption.BrowserReports);
  });

  it('files a deprecation at low severity, sanitized', () => {
    const source = src();
    const report = run(createBrowserReportErrorProvider(source));
    source.emit('report', rep());
    const r = req(report);
    expect(r.report.summary).toBe(
      'Deprecation: Prefixed fullscreen is deprecated, contact <redacted>',
    );
    expect(r.report.severity).toBe('low');
    expect(r.report.attributes).toEqual({
      report_type: 'deprecation',
      report_id: 'PrefixedFullscreen',
      report_source_file: 'https://app.example.com/a/{id}.js',
    });
    expect(crashOf(r)).toMatchObject({
      exception: {
        name: 'BrowserReport',
        domain: 'BrowserReport::deprecation',
        frames: [{ trace: 'BrowserReport.deprecation PrefixedFullscreen' }],
      },
    });
    expect(JSON.stringify(r)).not.toMatch(/bob@|12345/);
  });

  it('the same id with a different message is another report', () => {
    const source = src();
    const report = run(createBrowserReportErrorProvider(source));
    source.emit('report', rep({ message: 'one' }));
    source.emit('report', rep({ message: 'one' }));
    source.emit('report', rep({ message: 'two' }));
    expect(report).toHaveBeenCalledTimes(2);
  });

  it('an intervention is medium; with no id the message labels it; no file adds no attribute', () => {
    const source = src();
    const report = run(createBrowserReportErrorProvider(source));
    source.emit(
      'report',
      rep({ type: 'intervention', id: '', message: 'blocked', sourceFile: '' }),
    );
    const r = req(report);
    expect(r.report.summary).toBe('Intervention: blocked');
    expect(r.report.severity).toBe('medium');
    expect(r.report.attributes).toEqual({ report_type: 'intervention' });
    expect(crashOf(r)).toMatchObject({
      exception: { frames: [{ trace: 'BrowserReport.intervention blocked' }] },
    });
  });
});
