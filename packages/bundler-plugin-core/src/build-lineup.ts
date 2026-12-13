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

/**
 * Where the flush is published for a host that knows when ITS build is over but cannot import this package
 * (`@bugsee/astro`'s `astro:build:done`): Astro 5 builds through legacy `vite.build()` (no `buildApp` hook) and its
 * CLI ends with `process.exit(0)`, which skips `beforeExit`, so a build with no client script would never register.
 * A registered symbol, so every copy of this package in one process agrees.
 */
export const FLUSH_REGISTRATIONS_KEY = Symbol.for('bugsee.bundlerPlugin.flushRegistrations');

// Process-wide on purpose: the two builds are separate Vite configs (separate plugin instances) in one process.
const claimed = new Set<string>();
const held = new Map<
  string,
  { register: () => Promise<unknown>; empty: boolean; owner: object | undefined }
>();
// The Vite environments that have written an output, process-wide: with `sharedPlugins: false` Vite resolves the
// plugin again per environment, so the instance a `buildApp` hook runs on is not the one that saw the write.
const writtenEnvironments = new WeakSet<object>();

/** Remember that this Vite environment wrote an output. */
export function noteEnvironmentWritten(environment: object): void {
  writtenEnvironments.add(environment);
}

/** Whether this Vite environment has written an output. */
export function hasEnvironmentWritten(environment: object): boolean {
  return writtenEnvironments.has(environment);
}
let exitListener: (() => void) | undefined;
let exitWarning: (() => void) | undefined;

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
  /** The output has no stamped bundle: its record would carry no debug-id, so any output that has some replaces it. */
  empty = false,
  /** The Vite environment that wrote the output: a `buildApp` flush takes only its own builder's. */
  owner?: object,
): Promise<T | undefined> {
  if (role === undefined) {
    return register();
  }
  if (role === 'client') {
    // At most one client record per lineup: SvelteKit builds its service worker as a second client-consumer
    // output into the SAME directory after the first, and a second record would carry a different uuid.
    if (claimed.has(lineup)) {
      return undefined;
    }
    claimed.add(lineup);
    const waiting = held.get(lineup);
    held.delete(lineup);
    // A client output with no stamped bundle (an Astro client pass without islands) is a poorer record than a
    // server output already waiting: register THAT now, not at process end (Astro ends with `process.exit`,
    // which skips `beforeExit`).
    if (empty && waiting !== undefined && !waiting.empty) {
      return waiting.register() as Promise<T>;
    }
    return register();
  }
  const current = held.get(lineup);
  // The LAST server output with ids is held: it is the one built after the others (Astro builds `prerender`, whose
  // directory it deletes afterwards, then `ssr`); an output with none never replaces one that has some.
  if (!claimed.has(lineup) && (current === undefined || !empty || current.empty)) {
    held.set(lineup, { register, empty, owner });
    (globalThis as Record<symbol, unknown>)[FLUSH_REGISTRATIONS_KEY] = flushPendingRegistrations;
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
    if (exitWarning === undefined) {
      // Synchronous, the only thing allowed at 'exit': a process that ends with `process.exit()` skips
      // `beforeExit`, and a record that was never made must not be silent.
      exitWarning = () => {
        if (held.size > 0) {
          console.error(
            `[bugsee] ${held.size} build registration(s) were still waiting for the end of the build when the process exited (process.exit() skips the 'beforeExit' step that makes them). Register with registerBuild: 'always' from a client build, or let the process end normally.`,
          );
        }
      };
      process.once('exit', exitWarning);
    }
  }
  return undefined;
}

/** Register every held server output whose lineup no client output claimed. Called at `beforeExit`. */
export async function flushPendingRegistrations(
  /** Only the held outputs this says are theirs (a builder's own); all of them without it. */
  owns?: (owner: object | undefined) => boolean,
): Promise<void> {
  const pending = [...held].filter(([, entry]) => owns === undefined || owns(entry.owner));
  for (const [lineup] of pending) {
    held.delete(lineup);
  }
  let failure: { error: unknown } | undefined;
  for (const [lineup, { register }] of pending) {
    // A client output that claimed this lineup while an earlier registration of this loop was awaited wins.
    if (claimed.has(lineup)) {
      continue;
    }
    // The flush IS this lineup's one record: a client output that shows up later (a late post-hook environment,
    // Vite 8's top-level `input`, a `fallbackBuild`) must not make a second one.
    claimed.add(lineup);
    try {
      await register();
    } catch (error) {
      // One lineup's failure must not drop the others; the first is rethrown once all were tried.
      failure ??= { error };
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
  if (exitWarning !== undefined) {
    process.removeListener('exit', exitWarning);
    exitWarning = undefined;
  }
  delete (globalThis as Record<symbol, unknown>)[FLUSH_REGISTRATIONS_KEY];
}
