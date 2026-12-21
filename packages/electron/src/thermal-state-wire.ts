import { thermalStateWire as sharedWire } from '@bugsee/protocol';
import type { ElectronThermalState } from '@bugsee/trackers/electron';

// The wire table lives in `@bugsee/protocol` `thermal-state.ts` (the ONE definition, shared with the browser's Compute
// Pressure source; see the OPEN OWNER QUESTION there, bugsee-cocoa#288). Electron's `unknown` has no row there, so it is
// OMITTED (never written as a number).

/** The wire value of a thermal state, or undefined when it has none (a state this table has no row for included). */
export function thermalStateWire(state: ElectronThermalState): number | string | undefined {
  return sharedWire(state);
}
