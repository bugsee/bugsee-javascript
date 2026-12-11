// Property tests for the Remix / React Router `handleError` bridge.
//
// The hook's inputs come straight off the wire (an arbitrary request URL and method) and from a framework
// whose `args` shape varies between Remix v2, RR7 and the many hand-rolled `entry.server` setups. Two
// contracts are stated as properties rather than examples:
//   1. PRIVACY — the captured `path` never carries the query string or fragment (report attributes do not
//      pass the redaction pipeline, so a `?token=…` there would leak verbatim);
//   2. the binding project principle — an interceptor must not alter app behaviour: whatever it is handed,
//      the hook reports the SAME error object and never throws back into Remix's own error handling.
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { createHandleError } from './handle-error';

function fakeClient() {
  return {
    event: vi.fn<(name: string, params?: Record<string, unknown>) => void>(),
    logException: vi.fn<(error: unknown, options?: unknown) => Promise<{ ok: true }>>(
      async () => ({ ok: true }) as const,
    ),
  };
}

const SECRET = 'sup3rs3cr3t';

const REDACTED = '%3Credacted%3E';

/**
 * The captured path is the URL's pathname run through the shared path sanitizer, which scans the path for
 * `key=value` pairs ON PURPOSE (matrix parameters such as `;jsessionid=…`; `docs/design` + the disclosed cost in
 * `protocol/src/url.ts`: a `/key=` segment is read as a pair and its value redacted, over-redaction is the safe
 * direction). So the oracle is: a pathname with no `=` is reproduced EXACTLY; otherwise only values after an `=` may
 * be replaced by the redaction token, i.e. every `/`-segment keeps its text up to and including its first `=`, and
 * a segment without an `=` is untouched.
 */
function expectPathModelled(path: string, pathname: string): void {
  if (!pathname.includes('=')) {
    expect(path).toBe(pathname);
    return;
  }
  const got = path.split('/');
  const want = pathname.split('/');
  expect(got).toHaveLength(want.length);
  want.forEach((segment, i) => {
    const eq = segment.indexOf('=');
    if (eq === -1) {
      expect(got[i]).toBe(segment);
    } else {
      const head = segment.slice(0, eq + 1);
      expect(got[i]?.startsWith(head)).toBe(true);
      const rest = got[i]?.slice(head.length) ?? '';
      // what follows the first `=` is the original value, or carries the redaction token
      expect(rest === segment.slice(eq + 1) || rest.includes(REDACTED)).toBe(true);
    }
  });
}

/** Run the hook for `url` and return the captured `path:` attribution (undefined when none). */
function capturedPath(url: string): string | undefined {
  const client = fakeClient();
  createHandleError({ getClient: () => client as never })(new Error('x'), {
    request: { method: 'GET', url, signal: { aborted: false } } as unknown as Request,
  });
  const description = (
    client.logException.mock.calls[0] as unknown as [unknown, { extraDescription: string }]
  )[1].extraDescription;
  return description
    .split('\n')
    .find((line) => line.startsWith('  path: '))
    ?.slice('  path: '.length);
}

/** Arbitrary `handleError` args, including the degenerate shapes a non-standard entry.server can produce. */
const anyArgs = fc.oneof(
  fc.constant(undefined),
  fc.constant({}),
  fc.record(
    {
      request: fc.oneof(
        fc.constant(undefined),
        fc.record(
          {
            method: fc.string(),
            url: fc.webUrl(),
            signal: fc.record({ aborted: fc.constant(false) }),
          },
          { requiredKeys: [] },
        ),
      ),
      params: fc.oneof(fc.constant(undefined), fc.dictionary(fc.string(), fc.string())),
    },
    { requiredKeys: [] },
  ),
);

describe('createHandleError — properties', () => {
  it('never leaks the query string or fragment into the captured path', () => {
    fc.assert(
      fc.property(
        fc.webUrl({ withQueryParameters: true, withFragments: true }),
        fc.string({ minLength: 1 }),
        (base, key) => {
          const client = fakeClient();
          const sep = base.includes('?') ? '&' : '?';
          const url = `${base}${sep}${encodeURIComponent(key)}=${SECRET}`;
          createHandleError({ getClient: () => client as never })(new Error('x'), {
            request: { method: 'GET', url, signal: { aborted: false } } as unknown as Request,
          });
          const description = (
            client.logException.mock.calls[0] as unknown as [unknown, { extraDescription: string }]
          )[1].extraDescription;
          // the rendered attribution is `  path: <value>` (a string renders raw); pathnames are single-line
          const path = description
            .split('\n')
            .find((line) => line.startsWith('  path: '))
            ?.slice('  path: '.length);
          expect(description).not.toContain(SECRET);
          if (path === undefined) return; // unparseable URL → no path at all, also safe
          expect(path).not.toContain(SECRET);
          expect(path).not.toContain('?');
          expect(path).not.toContain('#');
          expectPathModelled(path, new URL(url).pathname);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('reports the SAME error object, whatever args it is handed, and never throws', () => {
    fc.assert(
      fc.property(anyArgs, (args) => {
        const client = fakeClient();
        const err = new Error('boom');
        expect(() =>
          createHandleError({ getClient: () => client as never })(err, args as never),
        ).not.toThrow();
        // Never swallowed, never wrapped, never re-ordered into a different mechanism.
        expect(client.logException).toHaveBeenCalledTimes(1);
        expect(client.logException.mock.calls[0]?.[0]).toBe(err);
        expect(client.logException.mock.calls[0]?.[1]).toMatchObject({ mechanism: 'http-error' });
        expect(client.event).not.toHaveBeenCalled(); // attribution never lands in events.user
      }),
      { numRuns: 200 },
    );
  });

  it('reports non-Error thrown values unchanged (Remix surfaces anything a loader threw)', () => {
    fc.assert(
      fc.property(fc.anything(), (thrown) => {
        const client = fakeClient();
        createHandleError({ getClient: () => client as never })(thrown, {
          request: { method: 'GET', url: 'https://a.test/x', signal: { aborted: false } } as never,
        });
        expect(client.logException.mock.calls[0]?.[0]).toBe(thrown);
      }),
      { numRuns: 200 },
    );
  });

  it('reports nothing at all for a cancelled request, whatever else the args carry', () => {
    fc.assert(
      fc.property(fc.webUrl(), fc.string(), (url, method) => {
        const client = fakeClient();
        createHandleError({ getClient: () => client as never })(new Error('x'), {
          request: { method, url, signal: { aborted: true } } as unknown as Request,
        });
        expect(client.logException).not.toHaveBeenCalled();
        expect(client.event).not.toHaveBeenCalled();
      }),
      { numRuns: 100 },
    );
  });
});

describe('createHandleError — pinned counterexamples', () => {
  it('fast-check seed 770721677 (#388): a trailing `key=` segment is redacted ON PURPOSE, the oracle models it', () => {
    const path = capturedPath('http://a.aa/key=?%20=sup3rs3cr3t');
    expect(path).toBe(`/key=${REDACTED}`);
    expectPathModelled(path as string, '/key=');
  });

  it('keeps an ordinary path exactly, and a matrix-style secret is redacted', () => {
    expect(capturedPath('https://a.test/users/42/edit')).toBe('/users/42/edit');
    expect(capturedPath('https://a.test/app;jsessionid=ABC/x')).toBe(
      `/app;jsessionid=${REDACTED}/x`,
    );
  });

  it('the oracle rejects a path that altered a segment other than a value after `=`', () => {
    expect(() => expectPathModelled('/other', '/key=')).toThrow();
    expect(() => expectPathModelled('/a/b', '/a')).toThrow();
    expect(() => expectPathModelled('/x/key=1', '/a/key=1')).toThrow();
    expect(() => expectPathModelled('/key=zzz', '/key=1')).toThrow();
    expect(() => expectPathModelled(`/oth=${REDACTED}`, '/key=1')).toThrow(); // the key must survive
  });
});
