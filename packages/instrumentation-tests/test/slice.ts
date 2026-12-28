/**
 * A suite too long for one CI job is declared once, in `<name>.suite.ts`, and run by one file per engine or runtime
 * (`<name>.webkit.browser.e2e.ts`: an import of the suite). The importing file's name picks the slice.
 */
export function sliceOfFile<T extends { name: string }>(
  items: readonly T[],
  testPath: string | undefined,
): T[] {
  const parts = (testPath ?? '').split('/').pop()?.split('.') ?? [];
  const slice = items.filter((item) => parts.includes(item.name.toLowerCase()));
  if (slice.length === 0)
    throw new Error(`${testPath} names none of: ${items.map((i) => i.name).join(', ')}`);
  return slice;
}
