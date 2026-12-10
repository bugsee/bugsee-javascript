import type { Bugsee } from '@bugsee/node';
import { describe, expect, it, vi } from 'vitest';
import { bugseeHono, requestName } from './middleware';

// The Hono 5 route pattern is read STRUCTURALLY from the request (no `hono` import). These pin the shape
// discriminator and every fallback to the raw path.
const KEY = Symbol('match-result');
const route = (path: unknown) => [[() => undefined, { path }], {}];
const makeReq = (result: unknown, extra: Record<string, unknown> = {}) => {
  class Req {
    method = 'GET';
    path = '/raw/1';
    routeIndex = 0;
    header() {
      return undefined;
    }
    get [KEY]() {
      return result;
    }
  }
  return Object.assign(new Req(), extra);
};
const nameOf = (req: object) => requestName({ req } as never);

describe('structural Hono 5 route lookup', () => {
  it('reads the pattern of the current route index from a symbol-keyed prototype getter', () => {
    const req = makeReq([[route('/*'), route('/users/:id')]], { routeIndex: 1 });
    expect(nameOf(req)).toBe('GET /users/:id');
    expect(nameOf(makeReq([[route('/*'), route('/users/:id')]]))).toBe('GET /*');
  });

  it('finds the getter on a deeper prototype (subclassed request)', () => {
    const base = makeReq([[route('/a/:x')]]);
    const child = Object.create(base) as object;
    expect(nameOf(child)).toBe('GET /a/:x');
  });

  it.each([
    ['a non-array result', 'nope'],
    ['an empty / malformed result', []],
    ['a result whose first element is not a list', [1]],
    ['entries that are not [[handler, route], params]', [[1, 2]]],
    ['a route without a string path', [[route(42)]]],
    ['an index past the end', [[route('/x')]], { routeIndex: 5 }],
  ] as [
    string,
    unknown,
    Record<string, unknown>?,
  ][])('falls back to the raw path for %s', (_n, result, extra) => {
    expect(nameOf(makeReq(result, extra))).toBe('GET /raw/1');
  });

  it('ignores symbol properties that are not accessors', () => {
    class Req {
      method = 'GET';
      path = '/raw/2';
    }
    (Req.prototype as unknown as Record<symbol, unknown>)[KEY] = [[route('/nope')]];
    expect(nameOf(new Req())).toBe('GET /raw/2');
  });

  it('falls back to the raw path when the getter throws', () => {
    class Req {
      method = 'GET';
      path = '/raw/3';
      get [KEY](): never {
        throw new Error('boom');
      }
    }
    expect(nameOf(new Req())).toBe('GET /raw/3');
  });

  it('uses the legacy routePath string (Hono 4) without looking at symbols', () => {
    const req = makeReq([[route('/ignored')]], { routePath: '/legacy/:id' });
    expect(nameOf(req)).toBe('GET /legacy/:id');
    expect(nameOf(makeReq(undefined, { routePath: '' }))).toBe('GET /raw/1');
  });

  it('end to end: the deepest index is tracked on a structural request', async () => {
    const setName = vi.fn();
    const txn = {
      getTraceId: () => 't',
      getSpanId: () => 's',
      isSampled: () => true,
      isFinished: () => false,
      setName,
      setDescription: vi.fn(),
      setAttribute: vi.fn(),
      setStatus: vi.fn(),
      getAttributes: () => ({}),
      finish: vi.fn(),
    };
    const store = {
      getCurrent: vi.fn(),
      run: (_c: unknown, fn: () => unknown) => fn(),
      enterWith: vi.fn(),
      setAttribute: vi.fn(),
      setTrace: vi.fn(),
    };
    const client = {
      getServiceProvider: () => ({ getImmediate: () => store }),
      ext: () => ({ startTransaction: () => txn }),
      logException: vi.fn(() => Promise.resolve()),
    } as unknown as Bugsee;
    const req = makeReq([[route('/*'), route('/users/:id'), route('/*')]]);
    const c = { req, res: { status: 200 } };
    await bugseeHono({ getClient: () => client })(c as never, async () => {
      (req as { routeIndex: number }).routeIndex = 1; // compose dispatches the handler …
      (req as { routeIndex: number }).routeIndex = 0; // … and restores on return
    });
    expect(setName).toHaveBeenLastCalledWith('GET /users/:id');
  });
});
