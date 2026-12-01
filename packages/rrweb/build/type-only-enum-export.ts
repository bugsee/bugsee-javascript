/**
 * The d.ts inliner (tsup `dts.resolve`) promotes `export type { EventType } from '@rrweb/types'` — an enum —
 * to a VALUE export (`export { EventType, record };`), so the declarations would promise a runtime `EventType`
 * the JS does not have. Move `name` back into the type-only export list so consumers keep every type-level use
 * (`EventType`, `EventType.FullSnapshot`, `typeof EventType`) with `import type`, and a value use is rejected.
 * Throws when the expected shape is absent so a tsup/rollup-plugin-dts change fails the build loudly.
 */
export function typeOnlyEnumExport(dts: string, name: string): string {
  const value = /^export \{ ([^}]*) \};$/m.exec(dts);
  const type = /^export type \{ ([^}]*) \};$/m.exec(dts);
  if (!value || !type) throw new Error('typeOnlyEnumExport: export lists not found in the d.ts');
  const valueNames = (value[1] as string).split(', ');
  if (!valueNames.includes(name))
    throw new Error(`typeOnlyEnumExport: ${name} is not a value export`);
  const typeNames = [...(type[1] as string).split(', '), name].sort();
  return dts
    .replace(value[0], `export { ${valueNames.filter((n) => n !== name).join(', ')} };`)
    .replace(type[0], `export type { ${typeNames.join(', ')} };`);
}
