import { describe, expect, it } from 'vitest';
import { typeOnlyEnumExport } from './type-only-enum-export';

describe('typeOnlyEnumExport', () => {
  it('moves the enum from the value export list to the type-only list (sorted)', () => {
    const dts =
      'declare x;\nexport { EventType, record };\nexport type { MaskAttributeFn, eventWithTime };\n';
    expect(typeOnlyEnumExport(dts, 'EventType')).toBe(
      'declare x;\nexport { record };\nexport type { EventType, MaskAttributeFn, eventWithTime };\n',
    );
  });

  it('throws when an export list is missing', () => {
    expect(() => typeOnlyEnumExport('export { a };\n', 'a')).toThrow(/export lists not found/);
    expect(() => typeOnlyEnumExport('export type { a };\n', 'a')).toThrow(/export lists not found/);
  });

  it('throws when the name is not a value export', () => {
    expect(() =>
      typeOnlyEnumExport('export { record };\nexport type { A };\n', 'EventType'),
    ).toThrow(/not a value export/);
  });
});
