import type { NetworkSource, SystemEvent } from '@bugsee/capture';
import type { Client, Clock, ReportingRequest } from '@bugsee/core';
import { createMultiKeyEmitter } from '@bugsee/core';
import type { NetworkEvent, NetworkStage } from '@bugsee/protocol';
import { EventName } from '@bugsee/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { CspViolationDetail } from './csp-violation-source';
import type { NavigationErrorDetail } from './navigation-api-source';
import type { BrowserReportDetail } from './reporting-observer-source';
import {
  createBrowserReportErrorProvider,
  createCspViolationReportProvider,
  createGraphicsContextLossReportProvider,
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
  it('declares five boolean options, all OFF by default, under their friendly names', () => {
    expect(SIGNAL_REPORT_OPTION_DEFINITIONS.map((d) => [d.friendly, d.key, d.default])).toEqual([
      ['detectNavigationErrors', DetectSignalOption.NavigationErrors, false],
      ['detectResourceErrors', DetectSignalOption.ResourceErrors, false],
      ['detectCspViolations', DetectSignalOption.CspViolations, false],
      ['detectBrowserReports', DetectSignalOption.BrowserReports, false],
      ['detectGraphicsContextLoss', DetectSignalOption.GraphicsContextLoss, false],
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

  it('spends a limiter slot whatever the client answers, and never retries a key', () => {
    const { source, spec: s } = spec({ rateLimit: { limit: 2, windowMs: 1000 } });
    const report = run(createSignalReportProvider(s), false);
    source.emit('s', 'a');
    source.emit('s', 'a');
    expect(report).toHaveBeenCalledTimes(1);
    source.emit('s', 'b');
    source.emit('s', 'c'); // the two slots are spent
    expect(report).toHaveBeenCalledTimes(2);
  });

  it('stop() unsubscribes and forgets the keys; a throwing describe never escapes the source', () => {
    const { source, spec: s } = spec();
    const provider = createSignalReportProvider(s);
    const report = run(provider);
    source.emit('s', 'a');
    provider.stop();
    source.emit('s', 'b');
    expect(report).toHaveBeenCalledTimes(1);
    // restarted: the keys were forgotten
    const again = run(provider);
    source.emit('s', 'a');
    expect(again).toHaveBeenCalledTimes(1);
    // a source whose emit does not contain its listeners' exceptions: the provider's own containment is what holds
    let listener: ((d: string) => void) | undefined;
    const boom = spec({
      subscribe: (l: (d: string) => void) => {
        listener = l;
        return () => undefined;
      },
      describe: () => {
        throw new Error('x');
      },
    });
    run(createSignalReportProvider(boom.spec));
    expect(() => listener?.('a')).not.toThrow();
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
  it('is not cut inside a surrogate pair', () => {
    const source = navSource();
    const report = run(createNavigationErrorReportProvider(source));
    source.emit('error', nav({ message: `${'x'.repeat(199)}\u{1F600}` }));
    expect(req(report).report.summary).toBe(`Navigation failed: TypeError: ${'x'.repeat(199)}`);
  });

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

  it('ownStage replays each failure as the before + error pair a capture provider writes (the before without the failure fields)', () => {
    const live = createMultiKeyEmitter<Record<NetworkStage, NetworkEvent>>();
    const failed = {
      timestamp: 5,
      id: 'r1',
      sequence: 'r1',
      mechanism: 'fetch',
      url: 'https://x.test/a.png',
      method: 'GET',
      type: 'error',
      status: 404,
      customError: 'img load failed',
      custom: { error: 'x' },
    } as NetworkEvent;
    const wrapped = withActivationReplay(live as NetworkSource, () => [failed], true);
    const seen: Array<[string, NetworkEvent]> = [];
    wrapped.onAny((stage, e) => seen.push([stage, e]));
    expect(seen.map(([stage]) => stage)).toEqual(['before', 'error']);
    expect(seen[0]?.[1]).toEqual({
      timestamp: 5,
      id: 'r1',
      sequence: 'r1',
      mechanism: 'fetch',
      url: 'https://x.test/a.png',
      method: 'GET',
      type: 'before',
    });
    expect(seen[1]?.[1]).toBe(failed);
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

describe('graphics context loss', () => {
  const src = () => createMultiKeyEmitter<{ event: SystemEvent }>();
  const lost = (params: Record<string, unknown> = {}): SystemEvent => ({
    name: EventName.GRAPHICS_CONTEXT_LOST,
    params: { api: 'webgl', ...params },
  });

  it('is named and gated by detectGraphicsContextLoss', () => {
    const p = createGraphicsContextLossReportProvider(src());
    expect(p.name).toBe('graphics-context-loss-report');
    expect(p.controllingOption).toBe(DetectSignalOption.GraphicsContextLoss);
  });

  it('files a report at once on a loss, without waiting for a restore', () => {
    const source = src();
    const report = run(createGraphicsContextLossReportProvider(source));
    source.emit('event', lost({ target: 'canvas#game.hero', statusMessage: 'GPU reset' }));
    const r = req(report);
    expect(r.report.summary).toBe('Graphics context lost: webgl on canvas#game.hero (GPU reset)');
    expect(r.report.severity).toBe('medium');
    expect(r.report.attributes).toEqual({
      graphics_api: 'webgl',
      graphics_target: 'canvas#game.hero',
      graphics_status: 'GPU reset',
    });
    expect(crashOf(r)).toMatchObject({
      exception: {
        name: 'GraphicsContextLoss',
        domain: 'GraphicsContextLoss::webgl',
        frames: [{ trace: 'GraphicsContextLoss.webgl canvas#game.hero' }],
      },
    });
  });

  it('a restore is not a failure: it files nothing', () => {
    const source = src();
    const report = run(createGraphicsContextLossReportProvider(source));
    source.emit('event', { name: EventName.GRAPHICS_CONTEXT_RESTORED, params: { api: 'webgl' } });
    expect(report).not.toHaveBeenCalled();
  });

  it('with no target or status: the api alone names it; other events are ignored', () => {
    const source = src();
    const report = run(createGraphicsContextLossReportProvider(source));
    source.emit('event', { name: EventName.PRIVATE_MODE_DETECTED, params: {} });
    source.emit('event', lost({ api: '2d' }));
    const r = req(report);
    expect(r.report.summary).toBe('Graphics context lost: 2d');
    expect(r.report.severity).toBe('low'); // a 2D context is restored by default
    expect(r.report.attributes).toEqual({ graphics_api: '2d' });
    expect(crashOf(r)).toMatchObject({
      exception: { frames: [{ trace: 'GraphicsContextLoss.2d' }] },
    });
  });

  it('a malformed api or free text degrades to "unknown" and no target', () => {
    const source = src();
    const report = run(createGraphicsContextLossReportProvider(source));
    source.emit('event', { name: EventName.GRAPHICS_CONTEXT_LOST, params: { api: 3, target: 4 } });
    const r = req(report);
    expect(r.report.summary).toBe('Graphics context lost: unknown');
    expect(r.report.attributes).toEqual({ graphics_api: 'unknown' });
    expect(r.report.severity).toBe('low');
  });

  it('is de-duplicated per (api, target); another canvas or api is another report', () => {
    const source = src();
    const report = run(createGraphicsContextLossReportProvider(source));
    source.emit('event', lost({ target: 'canvas#a' }));
    source.emit('event', lost({ target: 'canvas#a', statusMessage: 'again' }));
    source.emit('event', lost({ target: 'canvas#b' }));
    source.emit('event', lost({ target: 'canvas#a', api: '2d' }));
    expect(report).toHaveBeenCalledTimes(3);
  });

  it('is rate-limited like the other signals', () => {
    const source = src();
    const report = run(createGraphicsContextLossReportProvider(source));
    for (let i = 0; i < 30; i++) source.emit('event', lost({ target: `canvas#c${i}` }));
    expect(report).toHaveBeenCalledTimes(10);
  });

  it('sanitizes the free text', () => {
    const source = src();
    const report = run(createGraphicsContextLossReportProvider(source));
    source.emit(
      'event',
      lost({ target: 'canvas#bob@example.com', statusMessage: 'reset for bob@example.com' }),
    );
    expect(JSON.stringify(req(report))).not.toContain('bob@');
  });
});
