// Summary statistics for the replay-capture benchmark. Nearest-rank percentiles: with the small N of a
// benchmark run (10-30) interpolation would invent values no run produced.

export interface Summary {
  n: number;
  min: number;
  median: number;
  p95: number;
  max: number;
}

/** Nearest-rank percentile (`p` in (0, 100]) of a NON-EMPTY sorted ascending array: rank is in [1, n]. */
function percentile(sorted: readonly number[], p: number): number {
  return sorted[Math.ceil((p / 100) * sorted.length) - 1] as number;
}

/** min / median / p95 / max of a non-empty sample. The median of an even count is the mean of the middle two. */
export function summarize(values: readonly number[]): Summary {
  if (values.length === 0) throw new Error('summarize: no values');
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median =
    sorted.length % 2 === 1
      ? (sorted[mid] as number)
      : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
  return {
    n: sorted.length,
    min: sorted[0] as number,
    median,
    p95: percentile(sorted, 95),
    max: sorted[sorted.length - 1] as number,
  };
}

/** A fixed-precision number for tables. */
export const fmt = (value: number, digits = 1): string => value.toFixed(digits);
