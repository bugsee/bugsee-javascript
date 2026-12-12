// One build record per release, not one per output (#412). A framework that builds on Vite (SvelteKit,
// Astro, React Router/Remix, Nuxt) runs a CLIENT build and an SSR (server) build in one process. Registration
// is per output directory, so each of them registered its own build: two `js` builds, with different ids, in
// ONE lineup (same package, format and configuration), alternating in every size/dependency diff.
//
// The browser bundle is the build record (client-first, as Next.js does it: its server compilation registers
// with `registerBuild: false` once the browser one did). A server output therefore registers only when no
// client output of the same lineup does. Which of the two finishes first is up to the framework, so a server
// output is HELD, and registers when the process runs out of work only if no client output claimed the lineup
// by then: a server-only build (`vite build --ssr`) keeps its record. Only Vite states a role
// (`consumer === 'server'` / `build.ssr`); every other bundler passes none and registers as before.
//
// Source-map upload is not gated here: every output directory still uploads.

export type BuildRole = 'client' | 'server';

// Process-wide on purpose: the two builds are separate Vite configs (separate plugin instances) in one process.
const claimed = new Set<string>();
const held = new Map<string, () => Promise<unknown>>();
let exitListener: (() => void) | undefined;

/**
 * Run `register` for an output of the given role, or not.
 *
 * Resolves to `register`'s result for a client output (and for an output with no role), and to `undefined`
 * for a server output, whose registration is dropped (a client output got there first or arrives later) or
 * held until the process ends.
 */
export async function gateRegistration<T>(
  lineup: string,
  role: BuildRole | undefined,
  register: () => Promise<T>,
): Promise<T | undefined> {
  if (role === undefined) {
    return register();
  }
  if (role === 'client') {
    claimed.add(lineup);
    held.delete(lineup);
    return register();
  }
  if (!claimed.has(lineup) && !held.has(lineup)) {
    held.set(lineup, register);
    if (exitListener === undefined) {
      exitListener = () => {
        // Re-armed: an output held after this flush (a later build in the same process) gets its own.
        exitListener = undefined;
        // Nobody awaits a listener's promise. A failure (`failOnError`) must not become an unhandled
        // rejection that `--unhandled-rejections=warn` turns into a green exit: say it and fail the exit code.
        flushPendingRegistrations().catch((error: unknown) => {
          console.error(`[bugsee] build registration failed: ${String(error)}`);
          process.exitCode = 1;
        });
      };
      process.once('beforeExit', exitListener);
    }
  }
  return undefined;
}

/** Register every held server output whose lineup no client output claimed. Called at `beforeExit`. */
export async function flushPendingRegistrations(): Promise<void> {
  const pending = [...held];
  held.clear();
  let failure: { error: unknown } | undefined;
  for (const [lineup, register] of pending) {
    if (!claimed.has(lineup)) {
      try {
        await register();
      } catch (error) {
        // One lineup's failure must not drop the others; the first is rethrown once all were tried.
        failure ??= { error };
      }
    }
  }
  if (failure !== undefined) {
    throw failure.error;
  }
}

/** Test seam: forget every claim and every held registration. */
export function resetBuildLineupsForTests(): void {
  claimed.clear();
  held.clear();
  if (exitListener !== undefined) {
    process.removeListener('beforeExit', exitListener);
    exitListener = undefined;
  }
}
