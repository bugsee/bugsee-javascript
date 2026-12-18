// Validity gate of a benchmark run (#472): a number is only worth reporting when the recorder saw the whole page and
// masking held. Pure, so it is unit tested; it never looks at a timing.
import type { RunResult } from './page';

/** Reasons a run is invalid (empty when it is valid). `rows` is the number of rows the batch inserts. */
export function invalidReasons(result: RunResult, rows: number): string[] {
  const bad: string[] = [];
  if (result.leaked) bad.push('per-row user text reached the emitted events (masking failed)');
  if (!result.controlSeen) bad.push('the unmasked control text was never recorded');
  for (const name of ['start', 'checkout'] as const) {
    // A snapshot phase is a Meta event plus a FullSnapshot event; none means the snapshot silently did nothing.
    if (result[name].events < 2) {
      bad.push(
        `the ${name} phase emitted ${result[name].events} events, expected Meta + FullSnapshot`,
      );
    }
  }
  if (result.mutation.addedRows !== rows) {
    bad.push(
      `the mutation batch reported ${result.mutation.addedRows} added rows, expected ${rows}`,
    );
  }
  if (result.errors.length > 0)
    bad.push(`the recorder reported errors: ${result.errors.join(' | ')}`);
  return bad;
}
