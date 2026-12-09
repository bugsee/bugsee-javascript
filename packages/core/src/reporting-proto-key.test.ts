import { describe, expect, it } from 'vitest';
import { neutralizeRequest, type RequestSkeleton } from './reporting';

// Round 20: `neutralizeRequest` copied the report a handler produced with `Object.assign`, which SETS each own key: an own `__proto__`
// key (a JSON-parsed report, `Object.defineProperty`) became the copy's PROTOTYPE, so its fields were inherited into the report sent,
// and a setter on it threw out of the copy (contained only by the minimal-report fallback). The key is not a report field: left out.

const skeleton = {
  id: 'i',
  source: { type: 'manual', mechanism: 'programmatic' },
  report: { type: 'bug', severity: 3 },
} as unknown as RequestSkeleton;

const withOwnProto = (proto: object, fields: Record<string, unknown>): Record<string, unknown> => {
  const report: Record<string, unknown> = {};
  Object.defineProperty(report, '__proto__', {
    value: proto,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return Object.assign(report, fields);
};

describe('neutralizeRequest and an own __proto__ key (round 20)', () => {
  for (const detach of [false, true]) {
    it(`a setter on it never throws, and nothing of it is inherited (detach: ${detach})`, () => {
      let setterCalls = 0;
      const trap = {
        set severity(_value: unknown) {
          setterCalls += 1;
          throw new Error('setter');
        },
        set labels(_value: unknown) {
          setterCalls += 1;
          throw new Error('setter');
        },
      };
      const report = withOwnProto(trap, { type: 'bug', labels: ['a'], extra: 'kept' });
      const out = neutralizeRequest({ source: { type: 'manual' }, report }, skeleton, detach);
      const sent = out.report as unknown as Record<string, unknown>;
      expect(Object.getPrototypeOf(sent)).toBe(Object.prototype);
      expect(Object.hasOwn(sent, '__proto__')).toBe(false);
      expect(sent).toMatchObject({ type: 'bug', labels: ['a'], severity: 3, extra: 'kept' });
      expect(setterCalls).toBe(0);
    });
  }

  it('a JSON-parsed report with a "__proto__" key inherits none of its fields', () => {
    const parsed = JSON.parse(
      '{"source":{"type":"manual"},"report":{"type":"bug","__proto__":{"summary":"INHERITED","isAdmin":true}}}',
    );
    const sent = neutralizeRequest(parsed, skeleton, true).report as unknown as Record<
      string,
      unknown
    >;
    expect(Object.getPrototypeOf(sent)).toBe(Object.prototype);
    expect(sent.isAdmin).toBeUndefined();
    expect(sent.summary).toBeUndefined();
    expect(sent.type).toBe('bug');
  });
});
