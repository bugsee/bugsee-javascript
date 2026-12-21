import { describe, expect, it } from 'vitest';
import { THERMAL_STATE_WIRE, thermalStateWire } from './thermal-state';

describe('thermal_state wire table', () => {
  it('is the iOS int form, four states', () => {
    expect(THERMAL_STATE_WIRE).toStrictEqual({ nominal: 0, fair: 1, serious: 2, critical: 3 });
  });
  it('maps each state through the table only', () => {
    expect(['nominal', 'fair', 'serious', 'critical'].map(thermalStateWire)).toEqual([0, 1, 2, 3]);
  });
  it('answers undefined for unknown states and inherited keys', () => {
    for (const s of ['unknown', 'meltdown', '', 'toString', 'constructor', '__proto__'])
      expect(thermalStateWire(s)).toBeUndefined();
  });
});
