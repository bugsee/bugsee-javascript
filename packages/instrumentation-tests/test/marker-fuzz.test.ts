// A seeded, bounded PROPERTY test of capture recovery: random report markers (JSON read back from disk or IndexedDB, so any field can
// hold anything, inside the request and outside it) run through the REAL `recoverReports`. Every marker is either uploaded exactly once,
// as a bundle whose request.json and manifest.json the upload contract accepts (judged by the e2e-kit collector's own validator), or
// dropped with the one diagnostic that says its request cannot be assembled. Either way it is settled: no marker is left to retry forever.
import {
  type Bundle,
  createFileChunkBackend,
  createInMemoryChunkStorage,
  type ReportMarker,
  recoverReports,
} from '@bugsee/core';
import { contractErrors } from '@bugsee/e2e-kit';
import type { EnvironmentEnvelope } from '@bugsee/protocol';
import { strFromU8, unzipSync } from '@bugsee/util';
import { describe, expect, it } from 'vitest';

/** A deterministic generator (an LCG): the same seed always builds the same markers, so a failure names a reproducible case. */
function generator(seed: number) {
  let state = seed;
  const next = (): number => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
  const pick = <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)] as T;
  const SCALARS: readonly unknown[] = [
    undefined,
    null,
    0,
    1,
    -1,
    1.5,
    true,
    false,
    '',
    'x',
    'Crash',
    'crash',
    'bug',
    'error',
    'banana',
    'urgent',
    'HIGH',
    ' high ',
    'blocker',
    'verylow',
    'programmatic',
    'uncaught',
    '__proto__',
    [],
    {},
    ['a', 1, null],
    { a: 1 },
  ];
  const scalar = (): unknown => pick(SCALARS);
  const list = (): unknown =>
    next() < 0.7 ? Array.from({ length: Math.floor(next() * 4) }, scalar) : scalar();
  /** Sets `key` to a generated value, or leaves it absent (a quarter of the time). */
  const maybe = (target: Record<string, unknown>, key: string, value: () => unknown): void => {
    if (next() >= 0.25) target[key] = value();
  };
  return (i: number): ReportMarker => {
    const id = `r${i}`;
    const report: Record<string, unknown> = { id };
    for (const key of ['type', 'severity', 'summary', 'description', 'email']) {
      maybe(report, key, scalar);
    }
    maybe(report, 'labels', list);
    maybe(report, 'signatures', list);
    if (next() < 0.85) {
      report.labels ??= [];
      report.signatures ??= [];
    }
    report.attributes = {};
    const source: Record<string, unknown> = {
      type: pick(['crash', 'error', 'shake', 'code_upload', 'assert']),
    };
    maybe(source, 'mechanism', scalar);
    maybe(source, 'origin', scalar);
    // Since round 13 every field of the wrong type is assemblable (left out, told): only a source without a type, or a report that is not
    // an object, cannot be assembled. One marker in ten is made so, or the generator would never reach the drop.
    const broken = next() < 0.1;
    if (broken && next() < 0.5) delete source.type;
    return {
      generation: 1,
      request: {
        id,
        source,
        report: broken && source.type !== undefined ? pick([null, 'x', [], 5]) : report,
      },
      attributes: pick([{}, { a: 1 }, null, 'x', [1], { a: { b: 1 } }, { a: null }, undefined]),
      userIdentifier: pick([null, undefined, '', 'u@x', 42, { e: 1 }, true]),
    } as unknown as ReportMarker;
  };
}

const environment: EnvironmentEnvelope = {
  platform: { type: 'node', version: '20' },
  runtime: { type: 'node', version: '20.0.0' },
  sdk: { version: '1.0.0', type: 'javascript' },
};
const clock = { wallNow: () => 1_700_000_000_000, monotonicNow: () => 0 };

/** Recover ONE marker through the real pipeline: what was uploaded, what was told, and whether the marker was settled. */
async function recoverOne(marker: ReportMarker) {
  let live = [marker];
  const bundles: Bundle[] = [];
  const told: string[] = [];
  await recoverReports({
    backend: createFileChunkBackend(createInMemoryChunkStorage(), {
      generation: 999,
      cleanOtherGenerations: false,
    }),
    currentGeneration: 999,
    markers: {
      list: () => live,
      remove: (id: string) => {
        live = live.filter((m) => m.request.id !== id);
      },
    },
    context: () => ({ appToken: 't', environment, clock, fileName: () => 'b.zip' }),
    uploadPipeline: {
      enqueue: async (bundle: Bundle) => {
        bundles.push(bundle);
        return { ok: true };
      },
    },
    onError: (error) => told.push(String(error)),
  });
  return { bundles, told, settled: live.length === 0 };
}

const SEEDS = [1, 2, 3];
const MARKERS_PER_SEED = 150;

describe('capture recovery of random markers (seeded property test)', () => {
  it('the validator it uses is the collector one: a valid manifest passes, a wrong `attrs` is named', () => {
    const manifest = { version: 1, time: { start: 0, end: 1 }, files: [], attrs: {} };
    expect(contractErrors('manifestJson', manifest)).toEqual([]);
    expect(contractErrors('manifestJson', { ...manifest, attrs: 'x' })).toEqual([
      '/attrs must be object',
    ]);
  });

  for (const seed of SEEDS) {
    it(`seed ${seed}: every marker is uploaded once, contract-valid, or dropped as unassemblable; none is left behind`, async () => {
      const make = generator(seed);
      let uploaded = 0;
      for (let i = 0; i < MARKERS_PER_SEED; i++) {
        const marker = make(i);
        const where = `seed ${seed}, marker ${i}: ${JSON.stringify(marker)}`;
        const { bundles, told, settled } = await recoverOne(marker);
        expect(settled, where).toBe(true);
        if (bundles.length === 0) {
          expect(
            told.filter((t) => t.includes('whose request cannot be assembled')),
            where,
          ).toHaveLength(1);
          continue;
        }
        uploaded++;
        expect(bundles, where).toHaveLength(1);
        const files = unzipSync((bundles[0] as Bundle).body as Uint8Array);
        const request = JSON.parse(strFromU8(files['request.json'] as Uint8Array));
        const manifest = JSON.parse(strFromU8(files['manifest.json'] as Uint8Array));
        // Not normalised by design (async-origin-capture.md §15 ROUND 11 (c)): a `source.type` outside the trigger enum.
        const requestErrors = contractErrors('requestJson', request).filter(
          (e) => !e.startsWith('/source/type '),
        );
        expect(requestErrors, where).toEqual([]);
        expect(contractErrors('manifestJson', manifest), where).toEqual([]);
      }
      // The generator must exercise both outcomes, or the property says nothing about one of them.
      expect(uploaded).toBeGreaterThan(0);
      expect(uploaded).toBeLessThan(MARKERS_PER_SEED);
    });
  }
});
