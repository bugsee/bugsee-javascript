import { describe, expect, it } from 'vitest';
import { sanitizeNotRestoredReasons } from './not-restored-reasons';

describe('sanitizeNotRestoredReasons', () => {
  it('keeps reason tokens and DROPS every address, id and name, at every level', () => {
    const raw = {
      src: 'https://secret.example/page?token=1',
      id: 'main-id',
      name: 'main-name',
      url: 'https://secret.example/page?token=1',
      reasons: [{ reason: 'unload-listener' }, { reason: 'cache-control:no-store' }],
      children: [
        {
          src: 'https://ads.example/frame',
          id: 'frame-id',
          name: 'frame-name',
          url: 'https://ads.example/frame',
          reasons: [],
          children: [],
        },
      ],
    };
    const out = sanitizeNotRestoredReasons(raw);
    expect(out).toEqual({
      reasons: ['unload-listener', 'cache-control:no-store'],
      children: [{ reasons: [] }],
    });
    expect(JSON.stringify(out)).not.toMatch(/example|secret|frame-id|main-name/);
  });

  it.each([null, undefined, 'x', 3, true])('returns undefined for a non-object (%s)', (raw) => {
    expect(sanitizeNotRestoredReasons(raw)).toBeUndefined();
  });

  it('tolerates hostile shapes: non-array reasons/children, non-string or null reasons, null children', () => {
    expect(sanitizeNotRestoredReasons({ blocked: true, reasons: 'x', children: 'y' })).toEqual({
      reasons: [],
    });
    expect(
      sanitizeNotRestoredReasons({
        reasons: [null, { reason: 5 }, {}, { reason: 'ok' }],
        children: [null, 7, { reasons: ['x'] }],
      }),
    ).toEqual({ reasons: ['ok'], children: [{ reasons: [] }] });
  });

  it('caps reason length, reason count, depth and total node count', () => {
    const long = 'a'.repeat(200);
    const many = Array.from({ length: 40 }, () => ({ reason: 'r' }));
    const out = sanitizeNotRestoredReasons({ reasons: [{ reason: long }, ...many] });
    expect(out?.reasons[0]).toHaveLength(64);
    expect(out?.reasons).toHaveLength(20);

    // depth: a chain 8 deep keeps the root + 4 levels of children
    let chain: Record<string, unknown> = { reasons: ['x'] };
    for (let i = 0; i < 8; i++) chain = { blocked: true, children: [chain] };
    let depth = 0;
    let cur = sanitizeNotRestoredReasons(chain);
    while (cur?.children !== undefined) {
      depth++;
      cur = cur.children[0];
    }
    expect(depth).toBe(4);

    // node budget: a wide tree stops at 50 nodes in total
    const wide = { children: Array.from({ length: 100 }, () => ({ reasons: ['x'] })) };
    const w = sanitizeNotRestoredReasons(wide);
    expect(w?.children).toHaveLength(49); // root consumed one of the 50
  });
});
