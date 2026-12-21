import { describe, expect, it } from 'vitest';
import { withJsProfilingDocumentPolicy } from './document-policy';
import { withBugsee } from './with-bugsee';

// biome-ignore lint/suspicious/noExplicitAny: test bags of open-ended Next config
type Obj = Record<string, any>;
const headersOf = async (config: unknown): Promise<Obj[]> =>
  (config as { headers: () => Promise<Obj[]> }).headers();

const OWN: Obj = {
  source: '/:path*',
  has: [{ type: 'header', key: 'accept', value: '.*text/html.*' }],
  headers: [{ key: 'Document-Policy', value: 'js-profiling' }],
};

describe('withJsProfilingDocumentPolicy', () => {
  it('adds one rule matching document requests only (Accept: text/html)', async () => {
    const config = withJsProfilingDocumentPolicy({ reactStrictMode: true }) as Obj;
    expect(config.reactStrictMode).toBe(true);
    expect(await headersOf(config)).toEqual([OWN]);
    const [rule] = await headersOf(config);
    expect(
      new RegExp(`^${rule?.has[0].value}$`).test('text/html,application/xhtml+xml,*/*;q=0.8'),
    ).toBe(true);
    expect(new RegExp(`^${rule?.has[0].value}$`).test('application/json')).toBe(false);
  });

  it('keeps the app rules and puts its own first so a later app rule wins', async () => {
    const mine = { source: '/x', headers: [{ key: 'X-A', value: '1' }] };
    const config = withJsProfilingDocumentPolicy({ headers: async () => [mine] }) as Obj;
    expect(await headersOf(config)).toEqual([OWN, mine]);
  });

  it('appends to a Document-Policy the app already sets, whatever the key casing, and never overwrites it', async () => {
    const config = withJsProfilingDocumentPolicy({
      headers: async () => [
        {
          source: '/a',
          headers: [
            { key: 'document-policy', value: 'force-load-at-top' },
            { key: 'X', value: 'y' },
          ],
        },
        { source: '/b', headers: [{ key: 'Document-Policy', value: 'js-profiling=?0' }] },
      ],
    }) as Obj;
    expect(await headersOf(config)).toEqual([
      OWN,
      {
        source: '/a',
        headers: [
          { key: 'document-policy', value: 'force-load-at-top, js-profiling' },
          { key: 'X', value: 'y' },
        ],
      },
      { source: '/b', headers: [{ key: 'Document-Policy', value: 'js-profiling=?0' }] },
    ]);
  });

  it('passes through odd rules and a non-function / non-array headers', async () => {
    const odd = [null, 'x', { source: '/n' }, { source: '/h', headers: [null, { key: 3 }] }];
    expect(await headersOf(withJsProfilingDocumentPolicy({ headers: async () => odd }))).toEqual([
      OWN,
      ...odd,
    ]);
    expect(await headersOf(withJsProfilingDocumentPolicy({ headers: async () => 'nope' }))).toEqual(
      [OWN],
    );
    expect(await headersOf(withJsProfilingDocumentPolicy({ headers: 'nope' }))).toEqual([OWN]);
  });

  it('calls the app headers() bound to the config', async () => {
    const config = withJsProfilingDocumentPolicy({
      tag: 't',
      async headers(this: Obj) {
        return [{ source: `/${this.tag}`, headers: [] }];
      },
    }) as Obj;
    expect((await headersOf(config))[1]?.source).toBe('/t');
  });

  it('handles function and promise configs', async () => {
    const fn = withJsProfilingDocumentPolicy(async (phase: string) => ({ phase })) as unknown as (
      p: string,
      c: Obj,
    ) => Promise<Obj>;
    const out = await fn('phase-x', { defaultConfig: {} });
    expect(out.phase).toBe('phase-x');
    expect(await headersOf(out)).toEqual([OWN]);
    const promised = (await withJsProfilingDocumentPolicy(Promise.resolve({ a: 1 }))) as Obj;
    expect(promised.a).toBe(1);
    expect(await headersOf(promised)).toEqual([OWN]);
  });

  it('is idempotent on one config object', async () => {
    const once = withJsProfilingDocumentPolicy({}) as Obj;
    expect(withJsProfilingDocumentPolicy(once)).toBe(once);
    expect(await headersOf(once)).toHaveLength(1);
  });
});

describe('own rule freshness', () => {
  it('returns a new rule object per headers() call, so Next editing one in place cannot leak into the next', async () => {
    const config = withJsProfilingDocumentPolicy({}) as Obj;
    const [first] = await headersOf(config);
    (first as Obj).source = '/docs/:path*'; // what Next does with a base path
    (first as Obj).has.push('x');
    expect(await headersOf(config)).toEqual([OWN]);
  });
});

describe('withBugsee({ jsProfilingDocumentPolicy })', () => {
  const env = { env: {} as Record<string, string | undefined> };
  it('is OFF by default and for any non-true value', () => {
    for (const value of [undefined, false, 'true', 1, null]) {
      const config = withBugsee(
        { a: 1 },
        { disabled: true, jsProfilingDocumentPolicy: value as never },
        env,
      ) as Obj;
      expect(config.headers).toBeUndefined();
    }
  });
  it('adds the rule when on, even when disabled / without a token', async () => {
    const config = withBugsee({ a: 1 }, { disabled: true, jsProfilingDocumentPolicy: true }, env);
    expect(await headersOf(config)).toEqual([OWN]);
  });
  it('adds the rule in a non-build phase too (next start / dev)', async () => {
    const fn = withBugsee(
      () => ({ a: 1 }),
      { jsProfilingDocumentPolicy: true },
      env,
    ) as unknown as (p: string, c: Obj) => Promise<Obj>;
    expect(await headersOf(await fn('phase-production-server', { defaultConfig: {} }))).toEqual([
      OWN,
    ]);
  });
});
