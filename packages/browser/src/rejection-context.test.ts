import { describe, expect, it } from 'vitest';
import { describeUnlocatedRejection, type RejectionContextEnv } from './rejection-context';

const env = (over: Partial<RejectionContextEnv> = {}): RejectionContextEnv => ({
  location: {
    href: 'https://app.test/checkout?token=secret#/pay?x=1',
    origin: 'https://app.test',
    pathname: '/checkout',
    hash: '#/pay?x=1',
  },
  navigator: { onLine: true },
  performance: {
    now: () => 100,
    getEntriesByType: () => [
      {
        name: 'https://cdn.vendor.example/widget.js?key=SECRET',
        initiatorType: 'script',
        transferSize: 10,
        responseEnd: 5,
      },
      {
        name: 'https://app.test/app.js',
        initiatorType: 'script',
        transferSize: 10,
        responseEnd: 5,
      },
    ],
  },
  ...over,
});
const failures = (list: Array<{ host: string; ageMs: number }>) => ({ recent: () => list });

describe('describeUnlocatedRejection', () => {
  it('names the value type, the page, connectivity, recent failures and third-party script hosts', () => {
    const text = describeUnlocatedRejection(
      'plain',
      env(),
      failures([{ host: 'api.app.test', ageMs: 120 }]),
    );
    expect(text).toBe(
      [
        'Rejected with a value of type string (no stack, no source location): the code that rejected it cannot be named.',
        'Page: https://app.test/checkout#/pay',
        'Online: true',
        'Recent failed network requests (may or may not be related):',
        '  api.app.test 120 ms before',
        'Cross-origin script hosts on this page (not verified):',
        '  cdn.vendor.example',
      ].join('\n'),
    );
  });

  it('never includes a script path, a query string or a token', () => {
    const text = describeUnlocatedRejection('x', env(), failures([])) ?? '';
    expect(text).not.toContain('widget.js');
    expect(text).not.toContain('SECRET');
    expect(text).not.toContain('secret');
  });

  it('says "an error" for an Error with no frames', () => {
    const text = describeUnlocatedRejection(new Error('x'), env(), failures([]));
    expect(text).toContain('Rejected with an error that carries no stack or source location');
  });

  it('describes an Event reason by its kind', () => {
    const text = describeUnlocatedRejection(
      { [Symbol.toStringTag]: 'ProgressEvent' },
      env(),
      failures([]),
    );
    expect(text).toContain('a value of type event');
  });

  it('omits what is unknown, and still says what was rejected', () => {
    const text = describeUnlocatedRejection(
      42,
      { location: undefined, performance: undefined, navigator: undefined },
      failures([]),
    );
    expect(text).toBe(
      'Rejected with a value of type number (no stack, no source location): the code that rejected it cannot be named.',
    );
  });

  it('bounds the failures and the hosts listed', () => {
    const many = Array.from({ length: 9 }, (_v, i) => ({ host: `h${i}.test`, ageMs: i }));
    const entries = Array.from({ length: 7 }, (_v, i) => ({
      name: `https://s${i}.vendor.example/a.js`,
      initiatorType: 'script',
      transferSize: 1,
      responseEnd: 1,
    }));
    const text =
      describeUnlocatedRejection(
        'x',
        env({ performance: { now: () => 1, getEntriesByType: () => entries } }),
        failures(many),
      ) ?? '';
    expect(text.match(/ ms before/g)).toHaveLength(5);
    expect(text).toContain('  (+4 more)'); // failures: 9 - 5
    expect(text).toContain('  (+2 more)'); // hosts: 7 - 5
    expect(text.match(/s\d\.vendor\.example/g)).toHaveLength(5);
  });

  it('asks for failures from the last 10 seconds only', () => {
    const asked: number[] = [];
    describeUnlocatedRejection('x', env(), {
      recent: (windowMs) => {
        asked.push(windowMs);
        return [];
      },
    });
    expect(asked).toEqual([10_000]);
  });

  it('never throws on a hostile environment', () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('hostile');
        },
      },
    ) as RejectionContextEnv;
    expect(() => describeUnlocatedRejection('x', hostile, failures([]))).not.toThrow();
    expect(
      describeUnlocatedRejection('x', hostile, {
        recent: () => {
          throw new Error('x');
        },
      }),
    ).toContain('Rejected with a value of type string');
  });
});
