/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The shared-core modules the injectable IIFE does NOT carry, each swapped for a stub in `./stubs` that throws if reached.
 *
 * The WebView builds its client from `createClient`, whose body mentions the zip assemblers and the persistence stores for
 * the platforms that use them; a bundler cannot tell the WebView never takes those paths, so it keeps them (and fflate,
 * and the disk-pressure backend) in the string every mobile app ships and every frame parses. The paths are dead here by
 * construction: `launch()` always passes `triggerPipeline` (reports cross to native as messages), `captureStore` (the
 * streaming store), and persists nothing. Measured on the shipped IIFE: see `docs/research/webview-bundle-size.md`.
 *
 * A stub fails LOUD (a distinctive error) rather than silently, and the e2e `webview-shipped-boot` test boots the SHIPPED
 * artifact and asserts none was reached. Adding a module here needs the same proof.
 */
export const LEAN_MODULES = [
  'bundle-stream-assembler',
  'chunk-capture-store',
  'recovered-bundle',
] as const;

const STUB_DIR = fileURLToPath(new URL('../src/lean/stubs/', import.meta.url));
const CORE_MODULE = new RegExp(`[\\\\/]core[\\\\/]src[\\\\/](${LEAN_MODULES.join('|')})\\.ts$`);

interface LeanBuild {
  onLoad(
    options: { filter: RegExp },
    callback: (args: { path: string }) => { contents: string; loader: 'ts'; resolveDir: string },
  ): void;
  onStart(callback: () => void): void;
  onEnd(callback: () => { errors: Array<{ text: string }> } | undefined): void;
}

/**
 * The esbuild plugin of the injectable build. It fails the build when a listed module was never swapped (a rename in core
 * would otherwise switch the stub off silently and the size would creep back).
 */
export function leanCorePlugin(stubDir: string = STUB_DIR): {
  name: string;
  setup(build: LeanBuild): void;
} {
  return {
    name: 'bugsee-lean-core',
    setup(build) {
      const swapped = new Set<string>();
      // A watch or incremental rebuild starts clean: a module that left the graph must not stay counted from an earlier build.
      build.onStart(() => swapped.clear());
      build.onLoad({ filter: CORE_MODULE }, (args) => {
        const name = (CORE_MODULE.exec(args.path) as RegExpExecArray)[1] as string;
        swapped.add(name);
        return {
          contents: readFileSync(`${stubDir}${name}.ts`, 'utf8'),
          loader: 'ts',
          resolveDir: stubDir,
        };
      });
      build.onEnd(() => {
        const missing = LEAN_MODULES.filter((name) => !swapped.has(name));
        return missing.length > 0
          ? {
              errors: missing.map((name) => ({
                text: `lean core module "${name}" was never loaded: renamed or no longer reachable? Update build/lean-core-plugin.ts (the stub would otherwise be silently off)`,
              })),
            }
          : undefined;
      });
    },
  };
}
