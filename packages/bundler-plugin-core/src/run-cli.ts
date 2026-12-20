// SM-A1 — resolve + spawn the Rust `bugsee-cli` binary. The plugins never reimplement the CLI; they shell out
// to it (the @sentry/cli model). Spawning is behind an injectable seam so the orchestration is unit-testable
// without a real binary. Token/endpoint are passed via env vars (not argv) to keep secrets out of process lists.
import { spawn as nodeSpawn } from 'node:child_process';
import { createRequire } from 'node:module';

export type EnvRecord = Record<string, string | undefined>;

export interface SpawnResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type SpawnFn = (
  command: string,
  args: string[],
  options: { cwd?: string; env?: EnvRecord; signal?: AbortSignal },
) => Promise<SpawnResult>;

/** Default wall-clock budget for one `bugsee-cli` invocation. */
const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * The options handed to `node:child_process.spawn` — a pure function so they can be ASSERTED.
 *
 * They are this package's security surface, and they used to be an inline literal inside a
 * `/* v8 ignore *\/`'d adapter, which is how the review's `shell: true` mutation survived the whole suite.
 * `shell: true` on a command line carrying user-supplied paths is the single most dangerous change
 * possible here, so it is now something a test can see.
 */
export function spawnOptionsFor(options: { cwd?: string; env?: EnvRecord; signal?: AbortSignal }): {
  cwd?: string;
  env?: EnvRecord;
  signal?: AbortSignal;
  stdio: [string, string, string];
} {
  return {
    cwd: options.cwd,
    env: options.env,
    // NEVER a shell: the argv carries user-supplied output paths.
    // stdin is `ignore` so the child can never consume the build's input; both output streams are captured
    // for the error message.
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  };
}

export interface RunBugseeCliOptions {
  /** Sent as `BUGSEE_APP_TOKEN` (the CLI reads it as `--app-token`). */
  token?: string;
  /** Sent as `BUGSEE_ENDPOINT` (the CLI reads it as `--endpoint`). */
  endpoint?: string;
  /** Working directory for the spawned process. */
  cwd?: string;
  /** Injectable spawn (defaults to a node:child_process wrapper). */
  spawn?: SpawnFn;
  /** Injectable binary resolver (defaults to {@link resolveBugseeCli}). */
  resolveBinary?: (env: EnvRecord) => string;
  /** Injectable `@bugsee/cli` loader for the default resolver (tests). */
  loadCli?: (specifier: string) => BugseeCliPackage;
  /** Base environment (defaults to `process.env`). */
  env?: EnvRecord;
  /**
   * Wall-clock budget for the child, in ms. Default 120 000.
   *
   * Without one, the promise settled only on the child's `close`/`error`, so a CLI blocked on a hanging TCP
   * connect — reachable purely through a misconfigured `endpoint` on a firewalled CI network — left the
   * build pending until the CI job's own global timeout, with no diagnostic.
   */
  timeoutMs?: number;
  /**
   * Make sure the CLI's `build registered` line reaches stderr (`failedAfterRegistration` reads it) whatever
   * `RUST_LOG` says in the user's environment: appends `bugsee_cli::upload::build=info` to the filter (the exact target of the
   * line, so it also beats a user's more specific filter such as `bugsee_cli::upload=warn`; their other directives stay).
   */
  logRegistration?: boolean;
}

/** A non-zero `bugsee-cli` exit; carries the exit code + captured stderr. */
export class BugseeCliError extends Error {
  readonly code: number;
  readonly stderr: string;
  /** What the child wrote to stdout before failing: `build size-check --json` prints its verdict there on exit 40. */
  readonly stdout: string;
  constructor(message: string, code: number, stderr: string, stdout = '') {
    super(message);
    this.name = 'BugseeCliError';
    this.code = code;
    this.stderr = stderr;
    this.stdout = stdout;
  }
}

/**
 * Did this failed `bugsee-cli upload build` ALREADY register the build? The CLI registers first (the POST) and
 * uploads the optional sidecars (`--timings`, `--deps`) second, and both failures share the upload exit codes, so
 * the exit code cannot tell them apart. What it does print, on stderr, is the `build registered` line, and only
 * after the POST succeeded: so its presence proves the build exists and the failure was a sidecar's. Its absence
 * proves nothing (the log level can be changed), which falls back to "the registration failed". One place for
 * every sidecar (timings, dependencies). Log text is not a contract: it is only the FALLBACK for a bugsee-cli
 * that predates `upload build --json` (parseBuildOutcome below, bugsee-cli#110), which is the structured
 * outcome. Fail-safe by construction: no line means "the registration failed", as before.
 */
export function failedAfterRegistration(error: unknown): boolean {
  return error instanceof BugseeCliError && /\bbuild registered\b/.test(error.stderr);
}

/**
 * The JSON object a `--json` command printed on stdout: the whole of it, else its last non-empty line (a launcher
 * or banner may print before the CLI's object). `undefined` for anything that is not an object. Never throws.
 */
export function parseJsonObject(stdout: string): Record<string, unknown> | undefined {
  const lines = stdout.trim().split('\n');
  let value: unknown;
  for (const candidate of [stdout.trim(), lines[lines.length - 1] as string]) {
    try {
      value = JSON.parse(candidate);
      break;
    } catch {
      // try the next candidate
    }
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** The structured outcome of `bugsee-cli upload build --json` (one JSON object on stdout). */
export interface BuildOutcome {
  buildRegistered: boolean;
  buildId?: string;
  dryRun: boolean;
  /** Optional uploads (deps / timings) that failed AFTER a successful registration; the CLI still exits 0. */
  sidecarFailures: { sidecar: string; reason: string }[];
}

/**
 * Parse the `--json` stdout of `bugsee-cli upload build`. `undefined` when stdout is not that object (an older
 * CLI, empty output, anything else): the caller then falls back to the exit code, as before. Never throws.
 */
export function parseBuildOutcome(stdout: string): BuildOutcome | undefined {
  const o = parseJsonObject(stdout);
  if (o === undefined) {
    return undefined;
  }
  if (typeof o.build_registered !== 'boolean') {
    return undefined;
  }
  const failures = Array.isArray(o.sidecar_failures) ? o.sidecar_failures : [];
  return {
    buildRegistered: o.build_registered,
    ...(typeof o.build_id === 'string' ? { buildId: o.build_id } : {}),
    dryRun: o.dry_run === true,
    sidecarFailures: failures.flatMap((f: unknown) => {
      if (typeof f !== 'object' || f === null) {
        return [];
      }
      const { sidecar, reason } = f as Record<string, unknown>;
      return typeof sidecar === 'string' && typeof reason === 'string' ? [{ sidecar, reason }] : [];
    }),
  };
}

/** The slice of `@bugsee/cli`'s programmatic entry this module uses. */
export interface BugseeCliPackage {
  /** Absolute path to the platform binary; THROWS when there is none for this platform. */
  binaryPath(): string;
}

/**
 * Resolve the `bugsee-cli` binary: an explicit `BUGSEE_CLI_PATH` override wins, otherwise the native binary
 * reported by the installed `@bugsee/cli` package's `binaryPath()`, resolved from THIS module.
 *
 * It used to return the bare name `bugsee-cli` and rely on PATH. `@bugsee/cli` is a dependency of this
 * package, not of the consuming project, so under pnpm its bin is never linked into that project's root
 * `node_modules/.bin` — a real consumer's build failed with ENOENT, and it only ever worked inside this
 * monorepo because the binary happened to be on PATH there. Resolving through the package is independent
 * of PATH, of the package manager's layout, and of which script the build was started from.
 *
 * `BUGSEE_CLI_PATH` remains the escape hatch for locked-down CI (musl, `--no-optional`, mirrors that omit
 * the per-platform packages).
 */
export function resolveBugseeCli(
  env: EnvRecord = process.env,
  loadCli?: (specifier: string) => BugseeCliPackage,
): string {
  return resolveBugseeCliDetailed(env, loadCli).path;
}

/** {@link resolveBugseeCli}, plus WHY it fell back to the bare PATH name (`@bugsee/cli`'s own diagnostic). */
export function resolveBugseeCliDetailed(
  env: EnvRecord = process.env,
  /** Injectable package loading, so the not-installed fallback below is reachable in a test. */
  loadCli: (specifier: string) => BugseeCliPackage = (specifier) =>
    createRequire(import.meta.url)(specifier) as BugseeCliPackage,
): { path: string; reason?: string } {
  const override = env.BUGSEE_CLI_PATH;
  if (override !== undefined && override.trim() !== '') {
    return { path: override };
  }
  try {
    return { path: loadCli('@bugsee/cli').binaryPath() };
  } catch (error) {
    // Not installed (a consumer who deliberately pruned it), or installed with no binary for this platform
    // (`binaryPath()` throws): fall back to PATH so an explicitly-provisioned binary still works, rather
    // than failing outright here.
    // The reason is kept: `@bugsee/cli` names musl / `--no-optional` / missing platform scopes precisely.
    return {
      path: 'bugsee-cli',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * The exit code reported for a child that was TERMINATED rather than exited (`close` gives `code: null`).
 *
 * It used to be mapped to `0` — the shell's success code. A `bugsee-cli` killed by the Linux OOM killer on
 * a large source-map tree, or by a cancelled CI job's SIGTERM, therefore looked like a completed upload:
 * `uploadSourcemaps` treated it as CONFIRMED and went on to step 3, deleting the client `.map` files. The
 * only copy of the mapping, destroyed for symbols that were never delivered — with a green build.
 */
const SIGNAL_EXIT_CODE = -1;

/**
 * The real `node:child_process` adapter. Exported because the VCS dirtiness probe (vcs.ts) shells out to
 * `git` and must do it through the SAME hardened options as the CLI spawn — never a shell, stdin ignored,
 * both output streams captured.
 */
export const spawnProcess: SpawnFn = (command, args, options) =>
  new Promise<SpawnResult>((resolve, reject) => {
    const child = nodeSpawn(command, args, spawnOptionsFor(options) as never);
    let stdout = '';
    let stderr = '';
    /* v8 ignore next 2 -- `stdio: [_, 'pipe', 'pipe']` always gives us both streams; the `?.` only
       satisfies the nullable child_process types. */
    child.stdout?.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === null) {
        // Keep whatever the child managed to say, and name the signal — otherwise the failure is a bare
        // exit code with no cause anywhere in the build log.
        resolve({
          code: SIGNAL_EXIT_CODE,
          stdout,
          // NAMES NEITHER TOOL. A hard-coded "bugsee-cli" blamed the wrong binary once this adapter
          // started running `git` too — but `command` is no better: a `.js` BUGSEE_CLI_PATH
          // launcher runs as `process.execPath`, so an OOM-killed bugsee-cli would report that `node` had died. The caller
          // already names what it ran (`BugseeCliError`'s message), so this line only has to say what
          // happened.
          stderr: `${stderr}child process was terminated by signal ${String(signal)}\n`,
        });
        return;
      }
      resolve({ code, stdout, stderr });
    });
  });

/** Run `bugsee-cli <args…>`, resolving the binary and forwarding token/endpoint via env. Throws on non-zero. */
export async function runBugseeCli(
  args: string[],
  options: RunBugseeCliOptions = {},
): Promise<SpawnResult> {
  const env = options.env ?? process.env;
  const resolved = options.resolveBinary
    ? { path: options.resolveBinary(env) }
    : resolveBugseeCliDetailed(env, options.loadCli);
  const binary = resolved.path;
  // The default is a native binary, spawned directly. Only a `.js` launcher supplied through
  // `BUGSEE_CLI_PATH` goes through `process.execPath`: a `.js` file is not spawnable on Windows.
  const isScript = binary.endsWith('.js');
  const command = isScript ? process.execPath : binary;
  const commandArgs = isScript ? [binary, ...args] : args;
  const spawn = options.spawn ?? spawnProcess;

  const childEnv: EnvRecord = { ...env };
  if (options.token !== undefined) {
    childEnv.BUGSEE_APP_TOKEN = options.token;
  }
  // One endpoint for the CLI and for the plugin's own baseline lookup (which trims, and treats blank as the default):
  // padded is trimmed, blank (an explicit one, or the inherited variable) is removed rather than passed on.
  const endpoint = (options.endpoint ?? childEnv.BUGSEE_ENDPOINT)?.trim();
  if (endpoint === undefined || endpoint === '') {
    delete childEnv.BUGSEE_ENDPOINT;
  } else {
    childEnv.BUGSEE_ENDPOINT = endpoint;
  }
  if (options.logRegistration === true) {
    const filter = childEnv.RUST_LOG;
    childEnv.RUST_LOG =
      filter === undefined || filter === ''
        ? // RUST_LOG unset means the CLI's own default (`bugsee_cli=info`); setting it must not narrow that.
          'bugsee_cli=info,bugsee_cli::upload::build=info'
        : `${filter},bugsee_cli::upload::build=info`;
  }

  // The watchdog lives HERE rather than in the spawn adapter, so it is in the layer tests can drive. The
  // signal is what actually kills the child — rejecting alone would leave an orphan holding its handles.
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.(); // never keep the build's process alive on our account

  let result: SpawnResult;
  try {
    result = await spawn(command, commandArgs, {
      cwd: options.cwd,
      env: childEnv,
      signal: controller.signal,
    });
  } catch (error) {
    if (timedOut) {
      throw new Error(`bugsee-cli ${args.join(' ')} timed out after ${timeoutMs}ms`);
    }
    if (resolved.reason !== undefined && (error as { code?: unknown }).code === 'ENOENT') {
      // ENOENT is ambiguous (a missing binary OR a missing cwd), so keep the wording neutral and carry both
      // the cwd and the original message; the install guidance is conditional.
      throw new Error(
        `bugsee-cli could not be started (${(error as Error).message}; cwd: ${options.cwd ?? process.cwd()}). If the binary is missing: ${resolved.reason}. Install @bugsee/cli with its optional platform package, or set BUGSEE_CLI_PATH to a bugsee-cli binary.`,
        { cause: error },
      );
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }

  if (result.code !== 0) {
    throw new BugseeCliError(
      `bugsee-cli ${args.join(' ')} failed (exit ${result.code})`,
      result.code,
      result.stderr,
      result.stdout,
    );
  }
  return result;
}
