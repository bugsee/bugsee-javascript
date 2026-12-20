import type { BreadcrumbInput, OptionsContainer } from '@bugsee/core';
import { BugseeOption } from '@bugsee/protocol';
import { describe, expect, it, vi } from 'vitest';
import {
  type CspViolationDetail,
  createCspViolationDeduper,
  createCspViolationProvider,
  createCspViolationSource,
  cspViolationBreadcrumb,
  cspViolationKey,
} from './csp-violation-source';

function fakeTarget() {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  return {
    addEventListener(type: string, l: (event: Event) => void) {
      const set = listeners.get(type) ?? new Set();
      set.add(l);
      listeners.set(type, set);
    },
    removeEventListener(type: string, l: (event: Event) => void) {
      listeners.get(type)?.delete(l);
    },
    emit(type: string, event: unknown) {
      for (const l of listeners.get(type) ?? []) l(event as Event);
    },
    count: (type: string) => listeners.get(type)?.size ?? 0,
  };
}

const EVENT = {
  effectiveDirective: 'script-src-elem',
  blockedURI: 'https://cdn.example.com/lib.js?token=abc',
  disposition: 'enforce',
  sourceFile: 'https://app.example.com/main.js?token=xyz',
  lineNumber: 12,
  columnNumber: 7,
  statusCode: 200,
  sample: 'const secret = "hunter2"',
  documentURI: 'https://app.example.com/page',
};

const DETAIL: CspViolationDetail = {
  effectiveDirective: 'script-src-elem',
  blockedURI: 'https://cdn.example.com/lib.js',
  disposition: 'enforce',
  sourceFile: 'https://app.example.com/main.js',
  lineNumber: 12,
  columnNumber: 7,
  statusCode: 200,
};

function collect(target: ReturnType<typeof fakeTarget>) {
  const source = createCspViolationSource({ target });
  const seen: CspViolationDetail[] = [];
  const off = source.on('violation', (d) => seen.push(d));
  return { source, seen, off };
}

describe('createCspViolationSource', () => {
  it('listens to securitypolicyviolation only while subscribed, and detaches on unsubscribe', () => {
    const target = fakeTarget();
    const source = createCspViolationSource({ target });
    expect(target.count('securitypolicyviolation')).toBe(0);
    const off = source.on('violation', () => undefined);
    expect(target.count('securitypolicyviolation')).toBe(1);
    off();
    expect(target.count('securitypolicyviolation')).toBe(0);
  });

  it('maps every field, sanitizing both URLs, and never carries sample or documentURI', () => {
    const target = fakeTarget();
    const { seen } = collect(target);
    target.emit('securitypolicyviolation', EVENT);
    expect(seen).toStrictEqual([
      {
        effectiveDirective: 'script-src-elem',
        blockedURI: 'https://cdn.example.com/lib.js?token=%3Credacted%3E',
        disposition: 'enforce',
        sourceFile: 'https://app.example.com/main.js?token=%3Credacted%3E',
        lineNumber: 12,
        columnNumber: 7,
        statusCode: 200,
      },
    ]);
    expect(JSON.stringify(seen)).not.toContain('hunter2');
    expect(JSON.stringify(seen)).not.toContain('documentURI');
  });

  it('redacts what a PAGE address carries (Firefox/WebKit report it as sourceFile for an inline script)', () => {
    const target = fakeTarget();
    const { seen } = collect(target);
    target.emit('securitypolicyviolation', {
      ...EVENT,
      sourceFile: 'https://app.example.com/sso?ticket=ST-123&state=s1&session=abc&sid=q',
    });
    const file = seen[0]?.sourceFile ?? '';
    for (const secret of ['ST-123', 's1', 'abc', '=q']) expect(file).not.toContain(secret);
    expect(file).toContain('https://app.example.com/sso');
  });

  it('keeps Trusted Types violations: the directive and the sink / policy keywords', () => {
    const target = fakeTarget();
    const { seen } = collect(target);
    for (const blockedURI of ['trusted-types-sink', 'trusted-types-policy', 'wasm-eval']) {
      target.emit('securitypolicyviolation', {
        ...EVENT,
        effectiveDirective: 'require-trusted-types-for',
        blockedURI,
      });
    }
    expect(seen.map((d) => [d.effectiveDirective, d.blockedURI])).toStrictEqual([
      ['require-trusted-types-for', 'trusted-types-sink'],
      ['require-trusted-types-for', 'trusted-types-policy'],
      ['require-trusted-types-for', 'wasm-eval'],
    ]);
  });

  it('clips an absurd directive and ignores a made-up disposition (a page can dispatch its own event)', () => {
    const target = fakeTarget();
    const { seen } = collect(target);
    target.emit('securitypolicyviolation', {
      ...EVENT,
      effectiveDirective: 'x'.repeat(500),
      disposition: 'secret text',
    });
    expect(seen[0]?.effectiveDirective).toBe('x'.repeat(64));
    expect(seen[0]?.disposition).toBe('');
    target.emit('securitypolicyviolation', { ...EVENT, disposition: 'report' });
    target.emit('securitypolicyviolation', { ...EVENT, disposition: 'enforce' });
    expect(seen.slice(1).map((d) => d.disposition)).toStrictEqual(['report', 'enforce']);
  });

  it('listens on the document in the capture phase, so a handler on the element or an ancestor that stops propagation cannot hide a violation', () => {
    const calls: Array<[string, boolean | undefined]> = [];
    const target = {
      addEventListener: (_t: string, _l: unknown, c?: boolean) => calls.push(['add', c]),
      removeEventListener: (_t: string, _l: unknown, c?: boolean) => calls.push(['remove', c]),
    };
    createCspViolationSource({ target: target as never }).on('violation', () => undefined)();
    expect(calls).toStrictEqual([
      ['add', true],
      ['remove', true],
    ]);
  });

  it('ignores an event the page dispatched itself (isTrusted false)', () => {
    const target = fakeTarget();
    const { seen } = collect(target);
    target.emit('securitypolicyviolation', { ...EVENT, isTrusted: false });
    expect(seen).toStrictEqual([]);
    target.emit('securitypolicyviolation', { ...EVENT, isTrusted: true });
    expect(seen).toHaveLength(1);
  });

  it("ignores a browser extension's own violation: full URLs and the bare scheme browsers report", () => {
    const target = fakeTarget();
    const { seen } = collect(target);
    const blocked = [
      'chrome-extension://abcdef/x.js',
      'chrome-extension',
      'moz-extension',
      'safari-web-extension://id/x.png',
      'ms-browser-extension://id/y',
      'CHROME-EXTENSION://ABC/x',
    ];
    for (const blockedURI of blocked) {
      target.emit('securitypolicyviolation', { ...EVENT, blockedURI });
    }
    target.emit('securitypolicyviolation', {
      ...EVENT,
      sourceFile: 'moz-extension://uuid/inject.js',
    });
    expect(seen).toStrictEqual([]);
    // Look-alikes are the app's.
    target.emit('securitypolicyviolation', {
      ...EVENT,
      blockedURI: 'https://chrome-extension.example.com/x',
    });
    target.emit('securitypolicyviolation', { ...EVENT, blockedURI: 'chrome-extensions' });
    target.emit('securitypolicyviolation', {
      ...EVENT,
      blockedURI: 'https://example.com/a/chrome-extension',
    });
    expect(seen).toHaveLength(3);
  });

  it('never reads the sample getter', () => {
    const target = fakeTarget();
    const { seen } = collect(target);
    const sample = vi.fn(() => 'secret');
    target.emit(
      'securitypolicyviolation',
      Object.defineProperty({ ...EVENT }, 'sample', { get: sample }),
    );
    expect(seen).toHaveLength(1);
    expect(sample).not.toHaveBeenCalled();
  });

  it('keeps the browser keywords (inline, eval) as-is and redacts a data: payload', () => {
    const target = fakeTarget();
    const { seen } = collect(target);
    target.emit('securitypolicyviolation', { ...EVENT, blockedURI: 'inline', sourceFile: '' });
    target.emit('securitypolicyviolation', { ...EVENT, blockedURI: 'eval' });
    target.emit('securitypolicyviolation', { ...EVENT, blockedURI: 'data:text/html,secret stuff' });
    expect(seen.map((d) => d.blockedURI)).toStrictEqual(['inline', 'eval', 'data:%3Credacted%3E']);
    expect(seen[0]?.sourceFile).toBe('');
  });

  it('defaults absent or mistyped fields', () => {
    const target = fakeTarget();
    const { seen } = collect(target);
    target.emit('securitypolicyviolation', {
      lineNumber: NaN,
      columnNumber: '3',
      statusCode: null,
    });
    expect(seen).toStrictEqual([
      {
        effectiveDirective: '',
        blockedURI: '',
        disposition: '',
        sourceFile: '',
        lineNumber: 0,
        columnNumber: 0,
        statusCode: 0,
      },
    ]);
  });

  it('never throws into the page when the event is hostile', () => {
    const target = fakeTarget();
    const { seen } = collect(target);
    const hostile = {
      get effectiveDirective(): string {
        throw new Error('boom');
      },
    };
    expect(() => target.emit('securitypolicyviolation', hostile)).not.toThrow();
    expect(seen).toStrictEqual([]);
  });

  it('self-skips with no document', () => {
    vi.stubGlobal('document', undefined);
    try {
      const source = createCspViolationSource();
      expect(() => source.on('violation', () => undefined)()).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('defaults to the global document', () => {
    const target = fakeTarget();
    vi.stubGlobal('document', target);
    try {
      const { seen, off } = collect(target);
      const source = createCspViolationSource();
      const off2 = source.on('violation', (d) => seen.push(d));
      target.emit('securitypolicyviolation', EVENT);
      expect(seen).toHaveLength(2);
      off();
      off2();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('cspViolationKey', () => {
  it('is equal for equal violations and differs in every component', () => {
    expect(cspViolationKey({ ...DETAIL })).toBe(cspViolationKey(DETAIL));
    const variants: Partial<CspViolationDetail>[] = [
      { effectiveDirective: 'img-src' },
      { blockedURI: 'inline' },
      { disposition: 'report' },
      { sourceFile: 'x' },
      { lineNumber: 13 },
      { columnNumber: 8 },
    ];
    for (const v of variants) {
      expect(cspViolationKey({ ...DETAIL, ...v }), JSON.stringify(v)).not.toBe(
        cspViolationKey(DETAIL),
      );
    }
  });

  it('ignores statusCode (it is not part of the identity of a violation)
  ', () => {
    expect(cspViolationKey(
  ...DETAIL, statusCode: 0
  )).toBe(cspViolationKey(DETAIL))
});

it('does not collide when adjacent components shift characters', () => {
  expect(cspViolationKey({ ...DETAIL, effectiveDirective: 'a', blockedURI: 'bc' })).not.toBe(
    cspViolationKey({ ...DETAIL, effectiveDirective: 'ab', blockedURI: 'c' }),
  );
  // Even for values that contain the usual separator characters.
  expect(cspViolationKey({ ...DETAIL, effectiveDirective: 'a,b', blockedURI: 'c' })).not.toBe(
    cspViolationKey({ ...DETAIL, effectiveDirective: 'a', blockedURI: 'b,c' }),
  );
});
})

/** A clock that moves 10 s per reading, so the rate limit never engages while the key window stays open. */
const steppingClock = (): (() => number) => {
  let t = 0;
  return () => {
    t += 10_000;
    return t;
  };
};

describe('createCspViolationDeduper', () => {
  it('reports a key as seen within the window and fresh after it', () => {
    let t = 0;
    const d = createCspViolationDeduper(1000, () => t);
    expect(d.seen('a')).toBe(false);
    t = 999;
    expect(d.seen('a')).toBe(true);
    t = 1000; // the window runs from the FIRST report, so a flood still gets through once a second
    expect(d.seen('a')).toBe(false);
    t = 1500;
    expect(d.seen('a')).toBe(true);
  });

  it('tracks keys independently', () => {
    const d = createCspViolationDeduper(1000, () => 0);
    expect(d.seen('a')).toBe(false);
    expect(d.seen('b')).toBe(false);
    expect(d.seen('a')).toBe(true);
    expect(d.seen('b')).toBe(true);
  });

  it('bounds its memory: the oldest key is forgotten past 100 keys', () => {
    const d = createCspViolationDeduper(1e12, steppingClock());
    for (let i = 0; i < 101; i += 1) d.seen(`k${i}`);
    expect(d.seen('k1')).toBe(true); // exactly 100 remembered
    expect(d.seen('k100')).toBe(true); // newest still remembered
    expect(d.seen('k0')).toBe(false); // forgotten
  });

  it('evicts the LEAST RECENTLY SEEN key: a touched key survives', () => {
    const d = createCspViolationDeduper(1e12, steppingClock());
    for (let i = 0; i < 100; i += 1) d.seen(`k${i}`);
    d.seen('k0'); // touch: now the most recent
    d.seen('new'); // 101st key evicts k1, not k0
    expect(d.seen('k0')).toBe(true);
    expect(d.seen('k1')).toBe(false);
  });

  it('opens its first rate window at the first report, whatever the clock starts at', () => {
    let t = 5000;
    const d = createCspViolationDeduper(1000, () => t);
    for (let i = 0; i < 20; i += 1) expect(d.seen(`u${i}`)).toBe(false);
    expect(d.seen('over')).toBe(true);
    t = 14_999;
    expect(d.seen('still')).toBe(true);
    t = 15_000;
    expect(d.seen('again')).toBe(false);
  });

  it('does not count repeats inside a key window against the overall rate limit', () => {
    const d = createCspViolationDeduper(1000, () => 0);
    expect(d.seen('flood')).toBe(false);
    for (let i = 0; i < 50; i += 1) expect(d.seen('flood')).toBe(true);
    for (let i = 0; i < 19; i += 1) expect(d.seen(`other${i}`), `other${i}`).toBe(false);
  });

  it('rate-limits distinct keys: 20 per 10 s, then it reopens', () => {
    let t = 0;
    const d = createCspViolationDeduper(1000, () => t);
    for (let i = 0; i < 20; i += 1) expect(d.seen(`u${i}`), `u${i}`).toBe(false);
    expect(d.seen('u20')).toBe(true); // 21st distinct key inside the window
    t = 9999;
    expect(d.seen('u21')).toBe(true);
    t = 10_000;
    expect(d.seen('u22')).toBe(false); // new rate window
  });

  it('keeps working when the wall clock steps back (the default clock is monotonic)', () => {
    const wall = vi.spyOn(Date, 'now');
    const mono = vi.spyOn(performance, 'now');
    try {
      wall.mockReturnValue(1e12);
      mono.mockReturnValue(10);
      const d = createCspViolationDeduper();
      expect(d.seen('a')).toBe(false);
      wall.mockReturnValue(1e12 - 3_600_000); // the wall clock jumps back an hour...
      mono.mockReturnValue(2010); // ...while 2 s really pass
      expect(d.seen('a')).toBe(false); // the window is over
    } finally {
      wall.mockRestore();
      mono.mockRestore();
    }
  });

  it('falls back to Date.now where performance is absent', () => {
    vi.stubGlobal('performance', undefined);
    const wall = vi.spyOn(Date, 'now').mockReturnValue(100);
    try {
      const d = createCspViolationDeduper();
      expect(d.seen('a')).toBe(false);
      wall.mockReturnValue(2000);
      expect(d.seen('a')).toBe(false);
    } finally {
      wall.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('defaults to a 1 s window', () => {
    const now = vi.spyOn(performance, 'now');
    try {
      now.mockReturnValue(5000);
      const d = createCspViolationDeduper();
      expect(d.seen('a')).toBe(false);
      now.mockReturnValue(5999);
      expect(d.seen('a')).toBe(true);
      now.mockReturnValue(6000);
      expect(d.seen('a')).toBe(false);
    } finally {
      now.mockRestore();
    }
  });
});

describe('cspViolationBreadcrumb', () => {
  it('maps the detail to an error-level csp.violation breadcrumb', () => {
    expect(cspViolationBreadcrumb(DETAIL)).toStrictEqual({
      type: 'error',
      category: 'csp.violation',
      level: 'error',
      message:
        'CSP script-src-elem blocked https://cdn.example.com/lib.js at https://app.example.com/main.js:12:7',
      data: { ...DETAIL },
    });
  });

  it('is a warning for a report-only policy, and tolerates an unknown source and blocked URI', () => {
    const crumb = cspViolationBreadcrumb({
      ...DETAIL,
      disposition: 'report',
      sourceFile: '',
      blockedURI: '',
    });
    expect(crumb.level).toBe('warning');
    expect(crumb.message).toBe('CSP script-src-elem reported a resource');
    expect(cspViolationBreadcrumb({ ...DETAIL, disposition: 'report' }).message).toBe(
      'CSP script-src-elem reported https://cdn.example.com/lib.js at https://app.example.com/main.js:12:7',
    );
  });
});

describe('createCspViolationProvider', () => {
  const noOptions = {} as OptionsContainer;

  function setup(deduper?: Parameters<typeof createCspViolationProvider>[2]) {
    const target = fakeTarget();
    const source = createCspViolationSource({ target });
    const crumbs: BreadcrumbInput[] = [];
    const provider = createCspViolationProvider(source, (c) => crumbs.push(c), deduper);
    return { target, crumbs, provider };
  }

  it('is gated by captureBreadcrumbs', () => {
    expect(setup().provider.controllingOption).toBe(BugseeOption.CaptureBreadcrumbs);
  });

  it('turns violations into breadcrumbs while started and stops when stopped', () => {
    const { target, crumbs, provider } = setup(createCspViolationDeduper(1000, () => 0));
    provider.start(noOptions);
    target.emit('securitypolicyviolation', EVENT);
    expect(crumbs).toHaveLength(1);
    expect(crumbs[0]?.category).toBe('csp.violation');
    expect(JSON.stringify(crumbs)).not.toContain('hunter2');
    provider.stop();
    expect(target.count('securitypolicyviolation')).toBe(0);
    target.emit('securitypolicyviolation', { ...EVENT, lineNumber: 99 });
    expect(crumbs).toHaveLength(1);
  });

  it('drops a repeat of the same violation but keeps a different one', () => {
    const { target, crumbs, provider } = setup(createCspViolationDeduper(1000, () => 0));
    provider.start(noOptions);
    target.emit('securitypolicyviolation', EVENT);
    target.emit('securitypolicyviolation', EVENT);
    target.emit('securitypolicyviolation', { ...EVENT, effectiveDirective: 'img-src' });
    expect(
      crumbs.map((c) => (c.data as { effectiveDirective: string }).effectiveDirective),
    ).toStrictEqual(['script-src-elem', 'img-src']);
  });

  it('consults the injected deduper with the violation key (the seam another source shares)', () => {
    const seen = vi.fn(() => false);
    const { target, provider } = setup({ seen });
    provider.start(noOptions);
    target.emit('securitypolicyviolation', EVENT);
    expect(seen).toHaveBeenCalledWith(
      cspViolationKey({
        ...DETAIL,
        blockedURI: 'https://cdn.example.com/lib.js?token=%3Credacted%3E',
        sourceFile: 'https://app.example.com/main.js?token=%3Credacted%3E',
      }),
    );
  });

  it('builds its own default deduper', () => {
    const { target, crumbs, provider } = setup();
    provider.start(noOptions);
    target.emit('securitypolicyviolation', EVENT);
    target.emit('securitypolicyviolation', EVENT);
    expect(crumbs).toHaveLength(1);
  });
});
