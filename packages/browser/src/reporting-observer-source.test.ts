import type { BreadcrumbInput, OptionsContainer } from '@bugsee/core';
import { BugseeOption } from '@bugsee/protocol';
import { describe, expect, it, vi } from 'vitest';
import { createCspViolationDeduper } from './csp-violation-source';
import {
  type BrowserReportDetail,
  browserReportBreadcrumb,
  browserReportKey,
  createBrowserReportProvider,
  createBrowserReportSource,
} from './reporting-observer-source';

function fakeCtor() {
  const instances: Array<{
    cb: (reports: unknown[]) => void;
    options: { types: string[]; buffered: boolean };
    observe: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  }> = [];
  class Fake {
    observe = vi.fn();
    disconnect = vi.fn();
    cb: (reports: unknown[]) => void;
    options: { types: string[]; buffered: boolean };
    constructor(cb: (reports: unknown[]) => void, options: { types: string[]; buffered: boolean }) {
      this.cb = cb;
      this.options = options;
      instances.push(this);
    }
  }
  return { Ctor: Fake, instances };
}

const DEPRECATION = {
  type: 'deprecation',
  url: 'https://app.example.com/page?ticket=ST-1',
  body: {
    id: 'PrefixedFullscreen',
    message: 'Prefixed API is deprecated, see https://x.example.com/doc?token=abc123',
    sourceFile: 'https://app.example.com/main.js?token=xyz',
    lineNumber: 12,
    columnNumber: 7,
    anticipatedRemoval: new Date('2027-03-01T00:00:00Z'),
  },
};

function collect(Ctor: unknown) {
  const source = createBrowserReportSource({ ReportingObserver: Ctor as never });
  const seen: BrowserReportDetail[] = [];
  const off = source.on('report', (d) => seen.push(d));
  return { source, seen, off };
}

describe('createBrowserReportSource', () => {
  it('observes buffered deprecation + intervention only (never csp-violation), only while subscribed', () => {
    const { Ctor, instances } = fakeCtor();
    const source = createBrowserReportSource({ ReportingObserver: Ctor as never });
    expect(instances).toHaveLength(0);
    const off = source.on('report', () => undefined);
    expect(instances).toHaveLength(1);
    expect(instances[0]?.options).toStrictEqual({
      types: ['deprecation', 'intervention'],
      buffered: true,
    });
    expect(instances[0]?.observe).toHaveBeenCalledTimes(1);
    off();
    expect(instances[0]?.disconnect).toHaveBeenCalledTimes(1);
  });

  it('maps every field, sanitizing the file and the message, and never copies the report url', () => {
    const { Ctor, instances } = fakeCtor();
    const { seen } = collect(Ctor);
    instances[0]?.cb([DEPRECATION]);
    expect(seen).toStrictEqual([
      {
        type: 'deprecation',
        id: 'PrefixedFullscreen',
        message: expect.not.stringContaining('abc123'),
        sourceFile: 'https://app.example.com/main.js?token=%3Credacted%3E',
        lineNumber: 12,
        columnNumber: 7,
        anticipatedRemoval: '2027-03-01T00:00:00.000Z',
      },
    ]);
    expect(seen[0]?.message).toContain('Prefixed API is deprecated');
    expect(JSON.stringify(seen)).not.toContain('ST-1');
  });

  it('delivers an intervention and every report of a buffered batch', () => {
    const { Ctor, instances } = fakeCtor();
    const { seen } = collect(Ctor);
    instances[0]?.cb([
      DEPRECATION,
      { type: 'intervention', body: { id: 'NoAlert', message: 'alert blocked' } },
    ]);
    expect(seen.map((d) => d.type)).toStrictEqual(['deprecation', 'intervention']);
    expect(seen[1]).toStrictEqual({
      type: 'intervention',
      id: 'NoAlert',
      message: 'alert blocked',
      sourceFile: '',
      lineNumber: 0,
      columnNumber: 0,
      anticipatedRemoval: '',
    });
  });

  it('drops a csp-violation (the DOM source owns it) and unknown types', () => {
    const { Ctor, instances } = fakeCtor();
    const { seen } = collect(Ctor);
    instances[0]?.cb([
      { type: 'csp-violation', body: { message: 'x' } },
      { type: 'crash', body: {} },
      null,
    ]);
    expect(seen).toStrictEqual([]);
  });

  it("drops a browser extension's report", () => {
    const { Ctor, instances } = fakeCtor();
    const { seen } = collect(Ctor);
    instances[0]?.cb([
      {
        type: 'deprecation',
        body: { sourceFile: 'safari-web-extension://abc/x.js', message: 'm' },
      },
      {
        type: 'deprecation',
        body: { sourceFile: 'ms-browser-extension://abc/x.js', message: 'm' },
      },
      { type: 'deprecation', body: { sourceFile: 'CHROME-EXTENSION://abc/x.js', message: 'm' } },
      { type: 'deprecation', body: { sourceFile: 'chrome-extension', message: 'm' } },
      { type: 'deprecation', body: { sourceFile: 'chrome-extension://abc/x.js', message: 'm' } },
      { type: 'deprecation', body: { sourceFile: 'moz-extension://abc/x.js', message: 'm' } },
    ]);
    expect(seen).toStrictEqual([]);
  });

  it('clips id and message, ignores mistyped fields and an invalid anticipatedRemoval', () => {
    const { Ctor, instances } = fakeCtor();
    const { seen } = collect(Ctor);
    instances[0]?.cb([
      {
        type: 'deprecation',
        body: {
          id: 'i'.repeat(200),
          message: 'm'.repeat(2000),
          lineNumber: NaN,
          columnNumber: '3',
          anticipatedRemoval: new Date(Number.NaN),
        },
      },
      { type: 'deprecation', body: { anticipatedRemoval: null } },
      { type: 'deprecation' },
    ]);
    expect(seen[0]?.id).toBe('i'.repeat(64));
    expect(seen[0]?.message).toBe('m'.repeat(500));
    expect(seen[0]?.lineNumber).toBe(0);
    expect(seen[0]?.columnNumber).toBe(0);
    expect(seen[0]?.anticipatedRemoval).toBe('');
    expect(seen[1]?.anticipatedRemoval).toBe('');
    expect(seen).toHaveLength(3);
  });

  it('one hostile report never blocks the rest or throws into the browser', () => {
    const { Ctor, instances } = fakeCtor();
    const { seen } = collect(Ctor);
    const hostile = {
      get type(): string {
        throw new Error('boom');
      },
    };
    expect(() => instances[0]?.cb([hostile, DEPRECATION])).not.toThrow();
    expect(seen).toHaveLength(1);
  });

  it('self-skips when ReportingObserver is absent', () => {
    vi.stubGlobal('ReportingObserver', undefined);
    try {
      const source = createBrowserReportSource();
      expect(() => source.on('report', () => undefined)()).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('defaults to the global ReportingObserver', () => {
    const { Ctor, instances } = fakeCtor();
    vi.stubGlobal('ReportingObserver', Ctor);
    try {
      const source = createBrowserReportSource();
      const seen: BrowserReportDetail[] = [];
      const off = source.on('report', (d) => seen.push(d));
      instances[0]?.cb([DEPRECATION]);
      expect(seen).toHaveLength(1);
      off();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('self-skips when the engine rejects the constructor, and survives a throwing disconnect', () => {
    class Throws {
      constructor() {
        throw new TypeError('unsupported');
      }
    }
    const a = createBrowserReportSource({ ReportingObserver: Throws as never });
    expect(() => a.on('report', () => undefined)()).not.toThrow();
    class BadDisconnect {
      observe() {}
      disconnect() {
        throw new Error('x');
      }
    }
    const b = createBrowserReportSource({ ReportingObserver: BadDisconnect as never });
    expect(() => b.on('report', () => undefined)()).not.toThrow();
  });

  it('re-observes after a resubscribe, replaying the browser buffer only the first time', () => {
    const { Ctor, instances } = fakeCtor();
    const source = createBrowserReportSource({ ReportingObserver: Ctor as never });
    source.on('report', () => undefined)();
    source.on('report', () => undefined)();
    expect(instances).toHaveLength(2);
    expect(instances.map((i) => i.options.buffered)).toStrictEqual([true, false]);
  });
});

const DETAIL: BrowserReportDetail = {
  type: 'deprecation',
  id: 'X',
  message: 'old api',
  sourceFile: 'https://app.example.com/a.js',
  lineNumber: 3,
  columnNumber: 9,
  anticipatedRemoval: '2027-03-01T00:00:00.000Z',
};

describe('browserReportKey', () => {
  it('differs in every component', () => {
    expect(browserReportKey({ ...DETAIL })).toBe(browserReportKey(DETAIL));
    const variants: Partial<BrowserReportDetail>[] = [
      { type: 'intervention' },
      { id: 'Y' },
      { message: 'm' },
      { sourceFile: 'z' },
      { lineNumber: 4 },
      { columnNumber: 10 },
    ];
    const keys = new Set(variants.map((v) => browserReportKey({ ...DETAIL, ...v })));
    keys.add(browserReportKey(DETAIL));
    expect(keys.size).toBe(variants.length + 1);
  });
});

describe('browserReportBreadcrumb', () => {
  it('builds a warning in browser.<type> with the location and anticipatedRemoval', () => {
    expect(browserReportBreadcrumb(DETAIL)).toStrictEqual({
      type: 'system',
      category: 'browser.deprecation',
      level: 'warning',
      message: 'Deprecation: old api at https://app.example.com/a.js:3:9',
      data: {
        id: 'X',
        message: 'old api',
        sourceFile: 'https://app.example.com/a.js',
        lineNumber: 3,
        columnNumber: 9,
        anticipatedRemoval: '2027-03-01T00:00:00.000Z',
      },
    });
  });

  it('omits the location and anticipatedRemoval when unknown; labels an intervention', () => {
    const crumb = browserReportBreadcrumb({
      ...DETAIL,
      type: 'intervention',
      sourceFile: '',
      anticipatedRemoval: '',
    });
    expect(crumb.category).toBe('browser.intervention');
    expect(crumb.message).toBe('Intervention: old api');
    expect(crumb.data).not.toHaveProperty('anticipatedRemoval');
  });
});

describe('createBrowserReportProvider', () => {
  function setup(deduper?: { seen(key: string): boolean }) {
    const { Ctor, instances } = fakeCtor();
    const source = createBrowserReportSource({ ReportingObserver: Ctor as never });
    const crumbs: BreadcrumbInput[] = [];
    const provider = createBrowserReportProvider(source, (c) => crumbs.push(c), deduper);
    return { provider, crumbs, instances };
  }
  const options = (on: boolean) =>
    ({
      get: (k: string) => (k === BugseeOption.CaptureBreadcrumbs ? on : undefined),
    }) as unknown as OptionsContainer;

  it('is controlled by captureBreadcrumbs', () => {
    expect(setup().provider.controllingOption).toBe(BugseeOption.CaptureBreadcrumbs);
  });

  it('emits a breadcrumb once, drops a repeat, and stops observing on stop', () => {
    const { provider, crumbs, instances } = setup();
    provider.start(options(true));
    instances[0]?.cb([DEPRECATION]);
    instances[0]?.cb([DEPRECATION]);
    expect(crumbs).toHaveLength(1);
    expect(crumbs[0]?.category).toBe('browser.deprecation');
    provider.stop();
    expect(instances[0]?.disconnect).toHaveBeenCalled();
  });

  it('caps volume: at most 20 distinct reports per window', () => {
    const { provider, crumbs, instances } = setup();
    provider.start(options(true));
    instances[0]?.cb(
      Array.from({ length: 50 }, (_, i) => ({
        type: 'deprecation',
        body: { id: `id${i}`, message: 'm' },
      })),
    );
    expect(crumbs).toHaveLength(20);
  });

  it('drops a repeat for 60 s, then reports it again', () => {
    let t = 0;
    const { provider, crumbs, instances } = setup(createCspViolationDeduper(60_000, () => t));
    provider.start(options(true));
    instances[0]?.cb([DEPRECATION]);
    t = 59_999;
    instances[0]?.cb([DEPRECATION]);
    expect(crumbs).toHaveLength(1);
    t = 60_000;
    instances[0]?.cb([DEPRECATION]);
    expect(crumbs).toHaveLength(2);
  });

  it('defaults to a 60 s repeat window', () => {
    vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValueOnce(30_000);
    const { provider, crumbs, instances } = setup();
    provider.start(options(true));
    instances[0]?.cb([DEPRECATION]);
    instances[0]?.cb([DEPRECATION]);
    expect(crumbs).toHaveLength(1);
    vi.restoreAllMocks();
  });

  it('uses an injected deduper', () => {
    const seen = vi.fn(() => true);
    const { provider, crumbs, instances } = setup({ seen });
    provider.start(options(true));
    instances[0]?.cb([DEPRECATION]);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(crumbs).toHaveLength(0);
  });
});
