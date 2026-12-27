import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

// Runs a script in a CHILD node process that can import this package's TypeScript sources and the workspace packages they import (#876).
// A child, on purpose: connecting a Profiler session inside the vitest process corrupts vitest's own v8 coverage (see cpu-profiler.test.ts).
// Bare `--experimental-strip-types` cannot resolve the monorepo's extensionless relative imports (`@bugsee/util` -> `./backoff`), so the
// child registers `test-support/ts-resolve-hook.mjs`, which retries a failed relative specifier as `.ts` / `/index.ts`.
const REGISTER = pathToFileURL(
  fileURLToPath(new URL('../test-support/ts-register.mjs', import.meta.url)),
).href;

/** The file URL of a source next to this one, as an `import` specifier for the child's script. */
export const sourceUrl = (file: string): string =>
  pathToFileURL(fileURLToPath(new URL(file, import.meta.url))).href;

/** Run `script` (an ES module body, top-level await allowed) in the child; its LAST stdout line is parsed as JSON. */
export const runTsChild = async <T>(script: string, timeout = 25_000): Promise<T> => {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      '--experimental-strip-types',
      '--no-warnings',
      '--import',
      REGISTER,
      '--input-type=module',
      '--eval',
      script,
    ],
    { timeout },
  );
  return JSON.parse(stdout.trim().split('\n').pop() as string) as T;
};
