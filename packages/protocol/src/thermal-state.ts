import { ObjectHasOwn } from '@bugsee/util';

// The ONE place that decides what a thermal / pressure state looks like on the wire (`traces.system` `thermal_state`),
// shared by every JavaScript source of that trace: Electron main (macOS `getCurrentThermalState()`, Apple's
// `NSProcessInfoThermalState`) and the browser (Compute Pressure API `PressureObserver`, `nominal`..`critical`). Both
// sources use the same four names, so one table serves both and the viewer shows the same thing for either.
//
// OPEN OWNER QUESTION (bugsee-cocoa#288): the mobile SDKs disagree. iOS writes the int `0` nominal / `1` fair /
// `2` serious / `3` critical; Android writes a string. The spec's CURRENT form for JavaScript is the iOS int. If the
// mobile SDKs converge on Android's strings, change ONLY this table:
//
//   nominal -> 'normal', fair -> 'light', serious -> 'severe', critical -> 'critical'
//
// A state with no row (Electron's `unknown`, anything else) has NO wire value: it is OMITTED, never written as a number.
export const THERMAL_STATE_WIRE: Readonly<Record<string, number | string>> = {
  nominal: 0,
  fair: 1,
  serious: 2,
  critical: 3,
};

/** The wire value of a thermal / pressure state, or undefined when it has none (omit, never guess). */
export function thermalStateWire(state: string): number | string | undefined {
  return ObjectHasOwn(THERMAL_STATE_WIRE, state) ? THERMAL_STATE_WIRE[state] : undefined;
}
