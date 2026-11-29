import type { NetworkEvent } from '@bugsee/protocol';
import { describe, expect, it } from 'vitest';
import {
  type AttributionEnv,
  createFailureTracker,
  describeOpaqueScriptError,
  FAILURE_WINDOW_MS,
} from './cross-origin-attribution';

const ev = (p: Partial<NetworkEvent>): NetworkEvent =>
  ({
    timestamp: 0,
    id: '1',
    sequence: '1',
    mechanism: 'ws',
    url: '',
    method: 'GET',
    type: 'error',
    ...p,
  }) as NetworkEvent;

function env(entries: unknown[]): AttributionEnv {
  return {
    performance: { getEntriesByType: () => entries },
    location: { origin: 'https://app.test' },
  };
}
const script = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  initiatorType: 'script',
  transferSize: 1000,
  responseEnd: 10,
  ...extra,
});
const noFailures = { recent: () => [] };

describe('createFailureTracker', () => {
  it('records failed stages with their age, newest first, and ignores healthy traffic', () => {
    let t = 1000;
    const tr = createFailureTracker(() => t);
    tr.observe('complete', ev({ mechanism: 'fetch', url: 'https://ok.test/a', status: 200 }));
    tr.observe('complete', ev({ mechanism: 'fetch', url: 'https://nostatus.test/a' }));
    tr.observe('before', ev({ mechanism: 'fetch', url: 'https://before.test/a' }));
    tr.observe('error', ev({ url: 'wss://A.tawk.to/s?token=SECRET' }));
    t = 1500;
    tr.observe('complete', ev({ mechanism: 'fetch', url: 'https://api.test/x', status: 503 }));
    t = 1504;
    expect(tr.recent(5000)).toEqual([
      { host: 'api.test', ageMs: 4 },
      { host: 'a.tawk.to', ageMs: 504 },
    ]);
  });

  it('treats status 400 as failed but 399 as not', () => {
    const tr = createFailureTracker(() => 0);
    tr.observe('complete', ev({ url: 'https://a.test/', status: 399 }));
    tr.observe('complete', ev({ url: 'https://b.test/', status: 400 }));
    expect(tr.recent(5000).map((f) => f.host)).toEqual(['b.test']);
  });

  it('drops failures older than the window (inclusive) and refreshes a repeated host', () => {
    let t = 0;
    const tr = createFailureTracker(() => t);
    tr.observe('error', ev({ url: 'wss://a.test/' }));
    t = 5000;
    expect(tr.recent(5000)).toEqual([{ host: 'a.test', ageMs: 5000 }]);
    t = 9000;
    tr.observe('error', ev({ url: 'wss://b.test/' }));
    expect(tr.recent(5000)).toEqual([{ host: 'b.test', ageMs: 0 }]);
    tr.observe('error', ev({ url: 'wss://a.test/' }));
    expect(tr.recent(5000).map((f) => f.host)).toEqual(['a.test', 'b.test']);
  });

  it('is bounded, ignores unparsable urls and a throwing clock', () => {
    const tr = createFailureTracker(() => 1);
    for (let i = 0; i < 100; i++) tr.observe('error', ev({ url: `wss://h${i}.test/` }));
    tr.observe('error', ev({ url: 'not a url' }));
    tr.observe('error', ev({ url: 'file:///x' }));
    expect(tr.recent(5000)).toHaveLength(20);
    expect(tr.recent(5000)[0]?.host).toBe('h99.test');
    const bad = createFailureTracker(() => {
      throw new Error('x');
    });
    expect(() => bad.observe('error', ev({ url: 'wss://a.test/' }))).not.toThrow();
    expect(bad.recent(5000)).toEqual([]);
  });

  it('uses the system clock by default and clear() forgets everything', () => {
    const tr = createFailureTracker();
    tr.observe('error', ev({ url: 'wss://a.test/' }));
    expect(tr.recent(5000).map((f) => f.host)).toEqual(['a.test']);
    tr.clear();
    expect(tr.recent(5000)).toEqual([]);
  });
});

describe('createFailureTracker details', () => {
  it('ignores abort, close, open and message stages even with an error status', () => {
    const tr = createFailureTracker(() => 0);
    for (const stage of ['abort', 'close', 'open', 'message']) {
      tr.observe(stage, ev({ url: 'https://a.test/', status: 500 }));
      tr.observe(stage, ev({ url: 'https://a.test/' }));
    }
    expect(tr.recent(5000)).toEqual([]);
  });

  it('counts only the complete stage by status, and clamps a backwards clock to age 0', () => {
    let t = 1000;
    const tr = createFailureTracker(() => t);
    tr.observe('redirect', ev({ url: 'https://a.test/', status: 500 }));
    tr.observe('timing', ev({ url: 'https://b.test/', status: 500 }));
    expect(tr.recent(5000)).toEqual([]);
    tr.observe('error', ev({ url: 'https://c.test/' }));
    t = 900;
    expect(tr.recent(5000)).toEqual([{ host: 'c.test', ageMs: 0 }]);
  });
});

describe('describeOpaqueScriptError', () => {
  it('is undefined when there is nothing to attribute', () => {
    expect(describeOpaqueScriptError(env([]), noFailures)).toBeUndefined();
  });

  it('lists cross-origin script hosts only (no path, query or fragment), deduped, same-origin excluded', () => {
    const text = describeOpaqueScriptError(
      env([
        script('https://app.test/main.js'),
        script('https://cdn.a.test/x.js?key=SECRET#frag'),
        script('https://cdn.a.test/y.js?key=SECRET2'),
        script('https://b.test:8443/z.js', { initiatorType: 'img' }),
        script('https://c.test/z.js'),
      ]),
      noFailures,
    ) as string;
    expect(text).toContain('  cdn.a.test\n');
    expect(text).toContain('  c.test');
    expect(text.match(/cdn\.a\.test/g)).toHaveLength(1);
    expect(text).not.toContain('app.test');
    expect(text).not.toContain('b.test');
    expect(text).not.toMatch(/SECRET|frag|x\.js|key=/);
    expect(text).toMatch(/candidates, not verified/);
  });

  it('caps the list at 5 hosts and truncates long hosts', () => {
    const entries = Array.from({ length: 9 }, (_, i) => script(`https://h${i}.test/a.js`));
    const text = describeOpaqueScriptError(env(entries), noFailures) as string;
    expect(text.match(/h\d\.test/g)).toHaveLength(5);
    expect(text).toContain('(+4 more)');
    const long = describeOpaqueScriptError(
      env([script(`https://${'a'.repeat(200)}.test/a.js`)]),
      noFailures,
    ) as string;
    expect(long).toContain(`${'a'.repeat(100)}…`);
    expect(long).not.toContain('a'.repeat(101));
  });

  it('ranks a host with a recent network failure first and annotates it (BW-1)', () => {
    const text = describeOpaqueScriptError(
      env([script('https://cdn.other.test/a.js'), script('https://embed.tawk.to/widget.js')]),
      { recent: () => [{ host: 'vsb85.tawk.to', ageMs: 4 }] },
    ) as string;
    const lines = text.split('\n');
    const first = lines.findIndex((l) => l.includes('embed.tawk.to'));
    const other = lines.findIndex((l) => l.includes('cdn.other.test'));
    expect(first).toBeGreaterThan(-1);
    expect(first).toBeLessThan(other);
    expect(lines[first]).toContain('(network failure to vsb85.tawk.to 4 ms before)');
    expect(text).not.toContain('Recent failed network request');
  });

  it('ranks a no-CORS candidate ahead of a plain one but behind a failure match', () => {
    const text = describeOpaqueScriptError(
      env([
        script('https://plain.test/a.js'),
        script('https://nocors.test/a.js', { transferSize: 0 }),
        script('https://fail.test/a.js'),
      ]),
      { recent: () => [{ host: 'x.fail.test', ageMs: 1 }] },
    ) as string;
    const order = ['fail.test', 'nocors.test', 'plain.test'].map((h) => text.indexOf(`  ${h}`));
    expect(order[0]).toBeGreaterThan(-1);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('matches by site across co.uk-style suffixes and never across unrelated sites or IPs', () => {
    const text = describeOpaqueScriptError(
      env([script('https://x.other.co.uk/a.js'), script('https://x.foo.co.uk/a.js')]),
      { recent: () => [{ host: 'api.foo.co.uk', ageMs: 1 }] },
    ) as string;
    const lines = text.split('\n');
    const lineOf = (host: string) => lines.find((l) => l.trim().split(' ')[0] === host);
    expect(lineOf('x.foo.co.uk')).toContain('network failure');
    expect(lineOf('x.other.co.uk')).not.toContain('network failure');
    // a short ordinary second-level label is a site, not a public suffix
    const de = describeOpaqueScriptError(env([script('https://cdn.sap.de/a.js')]), {
      recent: () => [{ host: 'api.sap.de', ageMs: 1 }],
    }) as string;
    expect(de).toContain('(network failure to api.sap.de 1 ms before)');
    const ip = describeOpaqueScriptError(env([script('http://10.0.0.1/a.js')]), {
      recent: () => [{ host: '10.0.0.2', ageMs: 1 }],
    }) as string;
    expect(ip).not.toContain('(network failure');
    expect(ip).toContain('Recent failed network request: 10.0.0.2 1 ms before.');
    const v6 = describeOpaqueScriptError(env([script('http://[::1]:81/a.js')]), {
      recent: () => [{ host: '[::2]', ageMs: 1 }],
    }) as string;
    expect(v6).not.toContain('(network failure');
  });

  it('does not merge unrelated tenants of a shared hosting suffix', () => {
    const text = describeOpaqueScriptError(env([script('https://d111.cloudfront.net/a.js')]), {
      recent: () => [{ host: 'd222.cloudfront.net', ageMs: 1 }],
    }) as string;
    expect(text).not.toContain('(network failure');
    const same = describeOpaqueScriptError(env([script('https://d111.cloudfront.net/a.js')]), {
      recent: () => [{ host: 'd111.cloudfront.net', ageMs: 1 }],
    }) as string;
    expect(same).toContain('(network failure to d111.cloudfront.net 1 ms before)');
  });

  it('names a recent cross-origin failure even when no script matches it, but not a same-host one', () => {
    const text = describeOpaqueScriptError(env([]), {
      recent: () => [
        { host: 'app.test', ageMs: 2 },
        { host: 'vsb85.tawk.to', ageMs: 4 },
      ],
    }) as string;
    expect(text).toBe('Recent failed network request: vsb85.tawk.to 4 ms before.');
  });

  it('hints at missing CORS for a loaded cross-origin script with transferSize 0, honestly worded', () => {
    const text = describeOpaqueScriptError(
      env([script('https://cdn.nocors.test/a.js', { transferSize: 0 })]),
      noFailures,
    ) as string;
    expect(text).toContain('Hint: cdn.nocors.test likely withheld timing details');
    expect(text).toContain('crossorigin="anonymous"');
    expect(text).toContain('Access-Control-Allow-Origin');
  });

  it('keeps the no-CORS flag when a host has several entries, and names at most two hosts', () => {
    const text = describeOpaqueScriptError(
      env([
        script('https://a.test/1.js', { transferSize: 0 }),
        script('https://a.test/2.js'),
        script('https://b.test/1.js', { transferSize: 0 }),
        script('https://c.test/1.js', { transferSize: 0 }),
      ]),
      noFailures,
    ) as string;
    expect(text).toContain('Hint: a.test, b.test likely');
  });

  it('gives no CORS hint for a script with a transfer size, a failed status, or no finish time', () => {
    for (const extra of [
      { transferSize: 0, encodedBodySize: 10 }, // a cached, timing-allowed script keeps its body sizes
      { transferSize: 0, decodedBodySize: 10 },
      { transferSize: 10 },
      { transferSize: 0, responseStatus: 404 },
      { transferSize: 0, responseStatus: 200 }, // a real status means CORS is in place
      { transferSize: 0, responseEnd: 0 },
      { transferSize: undefined },
    ]) {
      const text = describeOpaqueScriptError(
        env([script('https://cdn.test/a.js', extra)]),
        noFailures,
      ) as string;
      expect(text).not.toContain('crossorigin');
    }
    const ok = describeOpaqueScriptError(
      env([
        script('https://cdn.test/a.js', {
          transferSize: 0,
          encodedBodySize: 0,
          decodedBodySize: 0,
          responseStatus: 0,
        }),
      ]),
      noFailures,
    ) as string;
    expect(ok).toContain('crossorigin');
  });

  it('never throws on a hostile or missing environment', () => {
    const hostile = {
      get performance(): never {
        throw new Error('no');
      },
      location: { origin: 'https://app.test' },
    } as unknown as AttributionEnv;
    expect(describeOpaqueScriptError(hostile, noFailures)).toBeUndefined();
    expect(describeOpaqueScriptError({}, noFailures)).toBeUndefined();
    expect(
      describeOpaqueScriptError(
        { performance: { getEntriesByType: () => [script('https://c.test/a.js')] } },
        noFailures,
      ),
    ).toBeUndefined();
    expect(
      describeOpaqueScriptError(
        env([null, 5, { name: 3 }, script('not a url'), script('ftp://x.test/a.js')]),
        noFailures,
      ),
    ).toBeUndefined();
    expect(
      describeOpaqueScriptError(env([]), {
        recent: () => {
          throw new Error('x');
        },
      }),
    ).toBeUndefined();
    expect(
      describeOpaqueScriptError(
        {
          performance: { getEntriesByType: () => 'nope' as unknown as unknown[] },
          location: { origin: 'https://app.test' },
        },
        noFailures,
      ),
    ).toBeUndefined();
  });
});

describe('attribution details', () => {
  it('resolves a schemeless failed request against the page URL', () => {
    const tr = createFailureTracker(
      () => 0,
      () => 'https://app.test/page',
    );
    tr.observe('error', ev({ url: '//api.widget.test/poll' }));
    tr.observe('error', ev({ url: '/relative' }));
    expect(tr.recent(5000).map((f) => f.host)).toEqual(['app.test', 'api.widget.test']);
    const none = createFailureTracker(() => 0);
    none.observe('error', ev({ url: '//api.widget.test/poll' }));
    expect(none.recent(5000)).toEqual([]);
  });

  it('ignores failures of the own site of the page, including its CDN, and lists one failing site once', () => {
    const text = describeOpaqueScriptError(
      {
        performance: {
          getEntriesByType: () => [
            script('https://cdn.app.test/a.js'),
            script('https://w.widget.test/a.js'),
          ],
        },
        location: { origin: 'https://www.app.test' },
      },
      {
        recent: () => [
          { host: 'api.app.test', ageMs: 1 },
          { host: 'a.widget.test', ageMs: 2 },
          { host: 'b.widget.test', ageMs: 3 },
        ],
      },
    ) as string;
    const lines = text.split('\n');
    expect(lines.find((l) => l.startsWith('  cdn.app.test'))).toBe('  cdn.app.test');
    expect(lines.find((l) => l.startsWith('  w.widget.test'))).toContain(
      'network failure to a.widget.test 2 ms',
    );
    expect(text).not.toContain('api.app.test');
    expect(text).not.toContain('Recent failed network request');
  });

  it('asks the tracker for failures within FAILURE_WINDOW_MS (5 s) only', () => {
    let asked = -1;
    describeOpaqueScriptError(env([]), {
      recent: (w) => {
        asked = w;
        return [];
      },
    });
    expect(asked).toBe(FAILURE_WINDOW_MS);
    expect(FAILURE_WINDOW_MS).toBe(5000);
  });

  it('ranks failure matches before the cap, and prints no "more" line at exactly 5', () => {
    const entries = Array.from({ length: 8 }, (_, i) => script(`https://h${i}.test/a.js`));
    const text = describeOpaqueScriptError(env(entries), {
      recent: () => [{ host: 'api.h7.test', ageMs: 1 }],
    }) as string;
    expect(text).toContain('h7.test (network failure');
    const five = describeOpaqueScriptError(env(entries.slice(0, 5)), noFailures) as string;
    expect(five).not.toContain('more)');
    expect(describeOpaqueScriptError(env(entries.slice(0, 6)), noFailures)).toContain('(+1 more)');
  });

  it('compares full origins: the same host on another port or scheme is cross-origin, and listed once', () => {
    const text = describeOpaqueScriptError(
      env([script('https://app.test:8443/a.js'), script('http://app.test/b.js')]),
      noFailures,
    ) as string;
    expect(text.split('\n').filter((l) => l === '  app.test')).toHaveLength(1);
  });

  it('clips long hosts in the failure note, the unmatched line and the hint', () => {
    const long = `${'a'.repeat(150)}.test`;
    const clipped = `${'a'.repeat(100)}…`;
    const matched = describeOpaqueScriptError(
      env([script(`https://x.${long}/a.js`, { transferSize: 0 })]),
      {
        recent: () => [{ host: long, ageMs: 1 }],
      },
    ) as string;
    expect(matched).not.toContain('a'.repeat(101));
    expect(matched).toContain(`failure to ${clipped}`);
    const unmatched = describeOpaqueScriptError(env([]), {
      recent: () => [{ host: long, ageMs: 1 }],
    }) as string;
    expect(unmatched).toContain(`request: ${clipped} 1`);
    const hint = describeOpaqueScriptError(
      env([script(`https://${long}/a.js`, { transferSize: 0 })]),
      noFailures,
    ) as string;
    expect(hint).toContain(`Hint: ${clipped} likely`);
  });

  it('keeps the no-CORS flag whichever entry of a host comes first, and honours the responseStatus boundary', () => {
    const plainFirst = describeOpaqueScriptError(
      env([script('https://a.test/1.js'), script('https://a.test/2.js', { transferSize: 0 })]),
      noFailures,
    ) as string;
    expect(plainFirst).toContain('Hint: a.test');
    const at400 = describeOpaqueScriptError(
      env([script('https://a.test/1.js', { transferSize: 0, responseStatus: 1 })]),
      noFailures,
    ) as string;
    expect(at400).not.toContain('Hint');
  });

  it('keeps IP hosts whole and three-label sites under co.<tld> only for 2-letter TLDs', () => {
    const ips = describeOpaqueScriptError(env([script('http://10.0.0.1/a.js')]), {
      recent: () => [{ host: '10.9.0.1', ageMs: 1 }],
    }) as string;
    expect(ips).not.toContain('(network failure');
    const shop = describeOpaqueScriptError(env([script('https://a.co.shop/a.js')]), {
      recent: () => [{ host: 'b.co.shop', ageMs: 1 }],
    }) as string;
    expect(shop).toContain('(network failure to b.co.shop 1 ms before)'); // 2-label site: shop is not a ccTLD pair
    const uk = describeOpaqueScriptError(env([script('https://a.x.co.uk/a.js')]), {
      recent: () => [{ host: 'b.y.co.uk', ageMs: 1 }],
    }) as string;
    expect(uk).not.toContain('(network failure');
  });
});

describe('attribution robustness and table details', () => {
  const reportedFailure = { recent: () => [{ host: 'api.widget.test', ageMs: 3 }] };

  it('lists a valid script next to junk entries, and survives an opaque page origin', () => {
    const text = describeOpaqueScriptError(
      env([null, 5, { name: 3 }, script('not a url'), script('https://c.test/a.js')]),
      noFailures,
    ) as string;
    expect(text).toContain('  c.test');
    const sandboxed = describeOpaqueScriptError(
      {
        performance: { getEntriesByType: () => [script('https://c.test/a.js')] },
        location: { origin: 'null' },
      },
      noFailures,
    ) as string;
    expect(sandboxed).toContain('  c.test');
  });

  it('still names a recent failure with no performance, no location, or a non-array entry list', () => {
    const line = 'Recent failed network request: api.widget.test 3 ms before.';
    expect(describeOpaqueScriptError({}, reportedFailure)).toBe(line);
    expect(
      describeOpaqueScriptError({ location: { origin: 'https://app.test' } }, reportedFailure),
    ).toBe(line);
    expect(
      describeOpaqueScriptError(
        {
          performance: { getEntriesByType: () => 'nope' as unknown as unknown[] },
          location: { origin: 'https://app.test' },
        },
        reportedFailure,
      ),
    ).toBe(line);
  });

  it('notes the matched failure AND names an unrelated failed host; two unrelated name the newest', () => {
    const text = describeOpaqueScriptError(env([script('https://cdn.widget.test/a.js')]), {
      recent: () => [
        { host: 'api.widget.test', ageMs: 1 },
        { host: 'x.other.test', ageMs: 2 },
        { host: 'y.third.test', ageMs: 3 },
      ],
    }) as string;
    expect(text).toContain('cdn.widget.test (network failure to api.widget.test 1 ms before)');
    expect(text).toContain('Recent failed network request: x.other.test 2 ms before.');
    expect(text).not.toContain('y.third.test');
  });

  it('keeps the full newest-last eviction order', () => {
    const tr = createFailureTracker(() => 1);
    for (let i = 0; i < 30; i++) tr.observe('error', ev({ url: `wss://h${i}.test/` }));
    expect(tr.recent(5000).map((f) => f.host)).toEqual(
      Array.from({ length: 20 }, (_, i) => `h${29 - i}.test`),
    );
  });

  it('ignores ports everywhere: failures, scripts and the page origin', () => {
    const tr = createFailureTracker(() => 0);
    tr.observe('error', ev({ url: 'wss://x.tawk.to:8443/s' }));
    expect(tr.recent(5000)[0]?.host).toBe('x.tawk.to');
    const text = describeOpaqueScriptError(
      {
        performance: {
          getEntriesByType: () => [
            script('https://embed.tawk.to:444/a.js'),
            script('http://localhost:3000/b.js'),
          ],
        },
        location: { origin: 'http://localhost:3000' },
      },
      {
        recent: () => [
          { host: 'x.tawk.to', ageMs: 1 },
          { host: 'localhost', ageMs: 1 },
        ],
      },
    ) as string;
    expect(text).toContain('  embed.tawk.to (network failure to x.tawk.to 1 ms before)');
    expect(text.split('\n').filter((l) => l.startsWith('  ') && l.includes(':'))).toEqual([]);
    expect(text.split('\n').filter((l) => l.includes('localhost'))).toEqual([]);
  });

  it('lists http and https scripts', () => {
    const text = describeOpaqueScriptError(
      env([script('http://plain.test/a.js')]),
      noFailures,
    ) as string;
    expect(text).toContain('  plain.test');
  });

  it.each([
    'cloudfront.net',
    'github.io',
    'herokuapp.com',
    'azurewebsites.net',
    'vercel.app',
    'netlify.app',
    'pages.dev',
    'workers.dev',
    'web.app',
    'firebaseapp.com',
  ])('does not merge tenants of the shared suffix %s', (suffix) => {
    const text = describeOpaqueScriptError(env([script(`https://a.${suffix}/x.js`)]), {
      recent: () => [{ host: `b.${suffix}`, ageMs: 1 }],
    }) as string;
    expect(text).not.toContain('(network failure');
  });

  it.each([
    'co',
    'com',
    'org',
    'net',
    'gov',
    'edu',
    'ac',
    'or',
    'ne',
    'go',
  ])('treats %s.uk-style hosts as a compound suffix', (second) => {
    const text = describeOpaqueScriptError(env([script(`https://a.x.${second}.uk/x.js`)]), {
      recent: () => [{ host: `b.y.${second}.uk`, ageMs: 1 }],
    }) as string;
    expect(text).not.toContain('(network failure');
  });

  it('notes the failure on every candidate of the failing site', () => {
    const text = describeOpaqueScriptError(
      env([script('https://cdn.tawk.to/a.js'), script('https://embed.tawk.to/a.js')]),
      { recent: () => [{ host: 'vsb85.tawk.to', ageMs: 4 }] },
    ) as string;
    expect(text.match(/network failure to vsb85\.tawk\.to 4 ms before/g)).toHaveLength(2);
  });
});

describe('attribution final details', () => {
  it('strips a trailing dot before deriving the site', () => {
    const text = describeOpaqueScriptError(env([script('https://cdn.widget.com./a.js')]), {
      recent: () => [
        { host: 'api.unrelated.com.', ageMs: 1 },
        { host: 'api.widget.com.', ageMs: 2 },
      ],
    }) as string;
    expect(text).toContain('(network failure to api.widget.com. 2 ms before)');
    const own = describeOpaqueScriptError(
      { performance: { getEntriesByType: () => [] }, location: { origin: 'https://www.app.com.' } },
      { recent: () => [{ host: 'api.widget.com.', ageMs: 2 }] },
    ) as string;
    expect(own).toContain('api.widget.com.');
  });

  it('names in the hint only hosts that are shown in the list', () => {
    const entries = [
      ...Array.from({ length: 5 }, (_, i) => script(`https://w${i}.test/a.js`)),
      script('https://hidden.nocors.test/a.js', { transferSize: 0 }),
    ];
    const text = describeOpaqueScriptError(env(entries), {
      recent: () => Array.from({ length: 5 }, (_, i) => ({ host: `api.w${i}.test`, ageMs: i })),
    }) as string;
    expect(text).toContain('(+1 more)');
    expect(text).not.toContain('hidden.nocors.test');
    expect(text).not.toContain('Hint');
  });

  it('clips at exactly 100 characters, not before', () => {
    const exact = `${'a'.repeat(96)}.com`; // 100 chars
    const text = describeOpaqueScriptError(
      env([script(`https://${exact}/a.js`)]),
      noFailures,
    ) as string;
    expect(text).toContain(`  ${exact}`);
    expect(text).not.toContain('…');
  });
});

describe('attribution of a failure hidden behind the cap', () => {
  it('still names a failure whose only matching candidate is not shown', () => {
    const entries = Array.from({ length: 6 }, (_, i) => script(`https://h${i}.test/a.js`));
    const text = describeOpaqueScriptError(env(entries), {
      recent: () => [{ host: 'api.h5.test', ageMs: 7 }],
    }) as string;
    // h5 is ranked first by its failure, so it is shown; a hidden one is exercised below
    expect(text).toContain('h5.test (network failure to api.h5.test 7 ms before)');
    const many = Array.from({ length: 6 }, (_, i) => ({ host: `api.h${i}.test`, ageMs: i + 1 }));
    const all = describeOpaqueScriptError(env(entries), { recent: () => many }) as string;
    expect(all).toContain('(+1 more)');
    expect(all).toContain('Recent failed network request: api.h5.test 6 ms before.');
  });
});

describe('multi-label AWS hosts', () => {
  it('keeps tenants of regional amazonaws.com endpoints apart', () => {
    const text = describeOpaqueScriptError(
      env([script('https://tenant-a.s3.us-west-2.amazonaws.com/x.js')]),
      {
        recent: () => [
          { host: 'tenant-b.s3.us-west-2.amazonaws.com', ageMs: 1 },
          { host: 'abc.execute-api.us-west-2.amazonaws.com', ageMs: 2 },
        ],
      },
    ) as string;
    expect(text).not.toContain('(network failure');
    const same = describeOpaqueScriptError(
      env([script('https://tenant-a.s3.us-west-2.amazonaws.com/x.js')]),
      { recent: () => [{ host: 'tenant-a.s3.us-west-2.amazonaws.com', ageMs: 1 }] },
    ) as string;
    expect(same).toContain('(network failure to tenant-a.s3.us-west-2.amazonaws.com 1 ms before)');
  });
});
