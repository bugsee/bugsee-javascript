import type { ElectronThermalState } from '@bugsee/trackers/electron';
import { describe, expect, it } from 'vitest';
import { thermalStateWire } from './thermal-state-wire';

describe('thermal_state wire table (OPEN OWNER QUESTION: bugsee-cocoa#288, int vs Android strings)', () => {
  it('thermalStateWire delegates to the shared protocol table (so changing the form is a one-place edit)', () => {
    const states: ElectronThermalState[] = ['unknown', 'nominal', 'fair', 'serious', 'critical'];
    expect(states.map(thermalStateWire)).toEqual([undefined, 0, 1, 2, 3]);
  });

  it('a state the table has no row for answers undefined (omit, never guess)', () => {
    expect(thermalStateWire('meltdown' as ElectronThermalState)).toBeUndefined();
  });

  it('does not resolve inherited Object.prototype keys as states', () => {
    expect(thermalStateWire('toString' as ElectronThermalState)).toBeUndefined();
    expect(thermalStateWire('constructor' as ElectronThermalState)).toBeUndefined();
  });
});
