/** The per-module size of a build, from esbuild's metafile: where the bytes of a shipped script come from. */

interface Metafile {
  outputs: Record<string, { bytes: number; inputs?: Record<string, { bytesInOutput: number }> }>;
}

/** One module's contribution to a script. */
export interface ModuleSize {
  /** `webview`, `core`, `browser`, ... for a workspace package; `npm:<name>` for a dependency. */
  group: string;
  /** The module's path relative to its package (`src/launch.ts`). */
  module: string;
  bytes: number;
}

/**
 * Splits a metafile input path into its package group and module. esbuild lists a workspace module relative to the build's
 * working directory (`../core/src/x.ts`, or `src/x.ts` for the package being built), a dependency under `node_modules`.
 */
export function classify(
  inputPath: string,
  ownPackage = 'webview',
): { group: string; module: string } {
  const workspace = /(?:packages\/|^\.\.\/)([^/]+)\/(src\/.*)$/.exec(inputPath);
  if (workspace !== null) {
    return { group: workspace[1] as string, module: workspace[2] as string };
  }
  const npm = /.*node_modules\/((?:@[^/]+\/)?[^/]+)\/(.*)$/.exec(inputPath);
  if (npm !== null) {
    return { group: `npm:${npm[1]}`, module: npm[2] as string };
  }
  if (inputPath.startsWith('src/')) {
    return { group: ownPackage, module: inputPath };
  }
  return { group: 'other', module: inputPath };
}

/** Every module that contributes bytes to the (single) output of `metafile`, largest first. */
export function moduleSizes(metafile: Metafile): ModuleSize[] {
  const sizes = new Map<string, ModuleSize>();
  for (const output of Object.values(metafile.outputs)) {
    for (const [path, { bytesInOutput }] of Object.entries(output.inputs ?? {})) {
      if (bytesInOutput <= 0) {
        continue;
      }
      const { group, module } = classify(path);
      const key = `${group}/${module}`;
      const known = sizes.get(key);
      if (known === undefined) {
        sizes.set(key, { group, module, bytes: bytesInOutput });
      } else {
        known.bytes += bytesInOutput;
      }
    }
  }
  return [...sizes.values()].sort((a, b) => b.bytes - a.bytes || a.module.localeCompare(b.module));
}

/** The totals per group, largest first. */
export function groupSizes(
  modules: readonly ModuleSize[],
): Array<{ group: string; bytes: number }> {
  const totals = new Map<string, number>();
  for (const m of modules) {
    totals.set(m.group, (totals.get(m.group) ?? 0) + m.bytes);
  }
  return [...totals.entries()]
    .map(([group, bytes]) => ({ group, bytes }))
    .sort((a, b) => b.bytes - a.bytes || a.group.localeCompare(b.group));
}

/** The text of the report: totals per group, then the `top` largest modules. */
export function formatReport(name: string, metafile: Metafile, top = 25): string {
  const modules = moduleSizes(metafile);
  const total = modules.reduce((sum, m) => sum + m.bytes, 0);
  const lines = [`${name}: ${total} B in ${modules.length} modules`, '', 'by package:'];
  for (const { group, bytes } of groupSizes(modules)) {
    lines.push(
      `  ${String(bytes).padStart(8)}  ${((bytes / total) * 100).toFixed(1).padStart(5)}%  ${group}`,
    );
  }
  lines.push('', `largest ${Math.min(top, modules.length)} modules:`);
  for (const m of modules.slice(0, top)) {
    lines.push(`  ${String(m.bytes).padStart(8)}  ${m.group}/${m.module}`);
  }
  return `${lines.join('\n')}\n`;
}
