// SM-A4 — capture the build's VCS metadata (primarily the commit SHA) so the backend can fetch a frame's
// ORIGINAL source from the customer's connected repository when the uploaded source map carries no
// `sourcesContent`.
//
// TWO THINGS THIS DELIBERATELY DOES NOT DO:
//
// 1. It does not reimplement CI/git detection. `bugsee-cli vcs-metadata` is the CANONICAL resolver — its
//    output shape is contractually byte-compatible with the Android Gradle plugin's `VcsMetadataResolver`
//    and the appserver's `sanitizeVcs`, and the iOS agent + the fastlane plugin were both deleted in favour
//    of shelling out to it. A fourth implementation, in JavaScript, is exactly the divergence that
//    consolidation removed. So we SPAWN it (plugins collect context; the CLI is the
//    engine).
// 2. It does not re-validate or re-shape the resolver's output. The fields are passed through opaquely, so
//    a provider added on the backend does not need a matching release here to survive the trip. The one
//    value we DO validate is the caller's own `commit` override, which is untrusted input typed by a human.
//
// What it ADDS on top of the CLI is the one case the canonical resolver has no notion of: a DIRTY WORKING
// TREE. A commit SHA only describes the built source if the built source was the commit.
import type { EnvRecord, RunBugseeCliOptions, SpawnFn, SpawnResult } from './run-cli';
import { runBugseeCli, spawnProcess } from './run-cli';

/**
 * The VCS metadata wire shape, snake_case because it IS the wire — `bugsee-cli vcs-metadata` emits it and
 * the appserver's `VcsMetadataSchema` stores it verbatim (`build.vcs.*`). Renaming a field here is a
 * cross-repo coordination event, not a local style choice.
 *
 * Every field is optional and simply absent when unknown, which is how the backend distinguishes "unknown"
 * from "known empty".
 */
export interface VcsMetadata {
  provider?: string;
  commit_sha?: string;
  base_sha?: string;
  branch?: string;
  base_branch?: string;
  pr_number?: number;
  repo?: string;
  /** Forward-compatible: fields the resolver gains are carried through untouched. */
  [key: string]: unknown;
}

/**
 * The appserver's own commit-SHA shape guard, verbatim (`build.vcs-helper.js` `validSha`, and the same
 * regex again on `VcsMetadataSchema.commit_sha` and in the `get_build_by_commit` tool). A value that
 * cannot pass this is one the backend would drop on arrival, so rejecting it here turns a silent
 * server-side discard into something the build log can say out loud.
 */
const COMMIT_SHA_RE = /^[0-9a-fA-F]{7,64}$/;

/**
 * Wall-clock budget for `bugsee-cli vcs-metadata`, in ms.
 *
 * Deliberately far below the 120 s upload budget: this is a metadata probe that forks `git rev-parse` at
 * worst, and it runs on the critical path of every production build. A network-mounted or enormous
 * repository must cost the build a few seconds and then be given up on, never the upload timeout.
 */
export const VCS_TIMEOUT_MS = 15_000;

/** Wall-clock budget for the `git diff` dirtiness probe, in ms. Same reasoning, smaller job. */
export const DIRTY_TIMEOUT_MS = 10_000;

/**
 * The dirtiness probe, with the one host-config setting that provably changes its answer PINNED rather
 * than inherited. The child inherits the ambient environment, so it reads the developer's or the CI
 * runner's `~/.gitconfig` and the repository's own `.git/config`.
 *
 * `diff.relative=true` scopes the diff to the CWD's subtree. This function is documented as covering the
 * whole repository, and in a monorepo built from one package directory that setting silently stops a
 * dirty sibling from counting — a SHA recorded for a tree that does not describe what was built.
 * MEASURED on git 2.50.1: probing `<repo>/pkg` with a modified `<repo>/a.txt` exits 0 (clean) with the
 * setting inherited and 1 (dirty) with it pinned.
 *
 * `-c` overrides the single invocation; nothing about the user's config is changed. It is safe on any
 * git: `-c` keys are not validated against a registry, so on a git predating `diff.relative` (2.31) the
 * pin is a silent no-op rather than an error.
 *
 * NOT PINNED, deliberately:
 * - `diff.autoRefreshIndex`. It is documented as controlling whether stat-only changes count, and an
 *   earlier revision of this file pinned it on the theory that a CI checkout's rewritten mtimes would
 *   otherwise read as dirty. That theory is WRONG for this command, and the pin was removed once it was
 *   actually measured: porcelain `git diff --quiet HEAD --` compares CONTENT for stat-unmatched entries
 *   and returns 0 either way, at both settings. Only the plumbing `git diff-index --quiet HEAD --` is
 *   stat-sensitive (it returns 1 on a pure mtime change) — which is the real reason this uses the
 *   porcelain, and the reason a future switch to plumbing would be a silent regression.
 * - `diff.ignoreSubmodules=all`, which makes a submodule differing from its recorded gitlink read clean.
 *   A `-c` would not fix it anyway: per-submodule `submodule.<name>.ignore` outranks the diff-level
 *   setting.
 * - Ambient `GIT_DIR` / `GIT_WORK_TREE` / `GIT_INDEX_FILE`. Git sets all three for every hook, so a build
 *   run from a `pre-commit` hook probes the commit-in-progress index rather than plain `projectRoot`.
 *
 * The unpinned cases all fail toward recording a SHA, never toward breaking a build.
 */
const GIT_DIRTY_ARGV = ['-c', 'diff.relative=false', 'diff', '--quiet', 'HEAD', '--'];

/** `git diff --quiet` reports "there is a difference" as exit 1; 0 is "no difference". */
const GIT_DIFF_CLEAN = 0;
const GIT_DIFF_DIRTY = 1;

/**
 * Resolve the caller's explicit commit override — the plugin `commit` option, else `BUGSEE_BUILD_COMMIT`.
 *
 * Returns the trimmed SHA, or `undefined` when absent OR malformed. Malformed is deliberately NOT an
 * error: a telemetry side effect must not break a production deploy, and the resolver below still runs.
 */
export function resolveCommitOverride(
  explicit: string | undefined,
  env: EnvRecord,
): string | undefined {
  const raw = explicit ?? env.BUGSEE_BUILD_COMMIT;
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  return COMMIT_SHA_RE.test(trimmed) ? trimmed : undefined;
}

/**
 * Is the working tree at `dir` different from `HEAD`?
 *
 * `true` dirty · `false` clean · `undefined` UNKNOWN (not a repository, no commits yet, no `git` on PATH,
 * a git that hung or was killed). Unknown is a distinct answer from dirty on purpose — see the gate in
 * {@link resolveVcsMetadata}.
 *
 * `git diff --quiet HEAD --` is the whole probe: comparing against `HEAD` (rather than the index) means a
 * STAGED-but-uncommitted change counts as dirty too, and it deliberately ignores UNTRACKED files — an
 * untracked file changes nothing about the source of any committed file, so counting it would disable the
 * feature on almost every real working checkout. The trailing `--` stops a path/revision ambiguity.
 *
 * `git` is PATH-resolved rather than pinned, for the same reason bugsee-cli's resolver does it: Homebrew,
 * asdf/mise and NixOS users have no `/usr/bin/git`, and pinning would silently disable this everywhere.
 */
export async function isWorkingTreeDirty(
  dir: string,
  spawn: SpawnFn = spawnProcess,
  timeoutMs: number = DIRTY_TIMEOUT_MS,
): Promise<boolean | undefined> {
  const result = await runGit(GIT_DIRTY_ARGV, dir, spawn, timeoutMs);
  if (result === undefined) {
    return undefined;
  }
  if (result.code === GIT_DIFF_CLEAN) {
    return false;
  }
  return result.code === GIT_DIFF_DIRTY ? true : undefined;
}

/**
 * Run one `git` probe under the dirtiness budget. Resolves `undefined` for EVERY failure — no git binary,
 * a timeout, an aborted child, a rejected spawn — because all of them mean "we cannot tell".
 */
async function runGit(
  argv: string[],
  dir: string,
  spawn: SpawnFn,
  timeoutMs: number,
): Promise<SpawnResult | undefined> {
  const controller = new AbortController();
  // ONE timer for both jobs: it aborts the child (which is what actually kills a hung `git`) and
  // resolves the race arm that stops US waiting on a spawn that ignores the signal. Two timers left a
  // pending closure per probe — harmless but accumulating once per rebuild under `--watch`.
  let onTimeout!: () => void;
  const timedOut = new Promise<undefined>((resolve) => {
    onTimeout = () => {
      controller.abort();
      // Resolving, not rejecting, keeps the timeout on the same "unknown" path as every other failure.
      resolve(undefined);
    };
  });
  const timer = setTimeout(onTimeout, timeoutMs);
  timer.unref?.(); // never keep the build's process alive on a git probe
  try {
    return await Promise.race([
      spawn('git', argv, { cwd: dir, signal: controller.signal }),
      timedOut,
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The full SHA of local `HEAD`, or `undefined` when it cannot be read. Used only to check that a CI
 * provider's env-var SHA names the commit that is actually checked out (see {@link resolveVcsMetadata}).
 */
export async function readHeadSha(
  dir: string,
  spawn: SpawnFn = spawnProcess,
  timeoutMs: number = DIRTY_TIMEOUT_MS,
): Promise<string | undefined> {
  const result = await runGit(['rev-parse', 'HEAD'], dir, spawn, timeoutMs);
  if (result === undefined || result.code !== 0) {
    return undefined;
  }
  const sha = result.stdout.trim();
  return COMMIT_SHA_RE.test(sha) ? sha : undefined;
}

/**
 * The tracked files that differ from `HEAD` (staged or not; untracked excluded, same as the dirtiness
 * probe), or `undefined` when they cannot be listed. `-z` so a path with a space or newline survives;
 * `diff.relative` is pinned for the same reason as in {@link GIT_DIRTY_ARGV}.
 */
export async function listChangedFiles(
  dir: string,
  spawn: SpawnFn = spawnProcess,
  timeoutMs: number = DIRTY_TIMEOUT_MS,
): Promise<string[] | undefined> {
  const result = await runGit(
    ['-c', 'diff.relative=false', 'diff', '--name-only', '-z', 'HEAD', '--'],
    dir,
    spawn,
    timeoutMs,
  );
  if (result === undefined || result.code !== 0) {
    return undefined;
  }
  return result.stdout.split('\0').filter((f) => f !== '');
}

/** How many changed paths a notice spells out before summarising the rest. */
export const MAX_LISTED_CHANGED_FILES = 10;

function describeChangedFiles(files: string[] | undefined): string {
  if (files === undefined) {
    return 'changed files: could not be listed';
  }
  if (files.length === 0) {
    return 'changed files: none listed by git';
  }
  const shown = files.slice(0, MAX_LISTED_CHANGED_FILES).join(', ');
  const rest = files.length - MAX_LISTED_CHANGED_FILES;
  return `changed files: ${shown}${rest > 0 ? ` and ${rest} more` : ''}`;
}

/** Two SHAs name the same commit: case-insensitive, and an abbreviation (>= 7 chars) matches its full form. */
function sameCommit(ci: unknown, head: string): boolean {
  if (typeof ci !== 'string' || ci.length < 7) {
    return false;
  }
  // `head` is always the full SHA (`rev-parse HEAD`), so only the CI value can be the abbreviation.
  return head.startsWith(ci.toLowerCase());
}

const ESCAPE_HATCHES =
  'Set BUGSEE_BUILD_COMMIT=<sha> (or the plugin `commit` option) to state the commit explicitly, or ' +
  'pass allowDirtyCommit: true to record it anyway.';

/** Injectable `bugsee-cli` runner, matching `runBugseeCli`. */
type RunCli = (args: string[], options: RunBugseeCliOptions) => Promise<SpawnResult>;

export interface ResolveVcsMetadataOptions {
  /** Directory the resolver inspects. Should be the project root (where `.git` lives). */
  projectRoot: string;
  /** Turn resolution off entirely. Default `true` (on). */
  enabled?: boolean;
  /** Explicit commit SHA, overriding whatever the resolver finds. */
  commit?: string;
  /** Environment consulted for `BUGSEE_BUILD_COMMIT`. Default `process.env`. */
  env?: EnvRecord;
  /**
   * Report a commit SHA even when the working tree is dirty. Default `false`.
   *
   * Off by default because the failure it prevents is silent and misleading: the backend would fetch the
   * committed version of a file and display those lines as the crashing frame's source. Wrong code shown
   * confidently is worse than no code shown.
   */
  allowDirtyCommit?: boolean;
  /** Injectable `bugsee-cli` runner (default {@link runBugseeCli}). */
  run?: RunCli;
  /** Injectable dirtiness probe (default {@link isWorkingTreeDirty}). */
  checkDirty?: (dir: string) => Promise<boolean | undefined>;
  /** Injectable local-`HEAD` reader (default {@link readHeadSha}). */
  readHead?: (dir: string) => Promise<string | undefined>;
  /** Injectable changed-file lister (default {@link listChangedFiles}). */
  listChanged?: (dir: string) => Promise<string[] | undefined>;
  /**
   * Where a user-actionable notice goes. Default: silence. A sink that THROWS is ignored — this
   * function's "never throws" contract is absolute, and losing the whole metadata object because a
   * host's logger blew up would be a far worse trade than losing one message.
   *
   * Only the cases a user can DO something about are reported — a malformed override they typed,
   * a SHA dropped because their tree was dirty, and a CI SHA kept despite a dirty tree. Everything
   * else (no repo, no `git`, an old CLI) is the ordinary state of a build that simply has no VCS
   * context, and warning about it on every build would be noise.
   */
  onNotice?: (message: string) => void;
}

/**
 * Collect the build's VCS metadata. Returns `undefined` when nothing could be determined — never throws,
 * and never fails a build.
 */
export async function resolveVcsMetadata(
  options: ResolveVcsMetadataOptions,
): Promise<VcsMetadata | undefined> {
  const { projectRoot } = options;
  const sink = options.onNotice;
  const notice = (message: string): void => {
    try {
      sink?.(message);
    } catch {
      // See the note on `onNotice`. A throwing sink must not cost the caller its VCS metadata.
    }
  };
  const env = options.env ?? process.env;
  // An UNSET env var and one set to the empty string are the same intention. CI templating produces
  // the latter constantly (BUGSEE_BUILD_COMMIT set from an unset CI variable), and the token resolution
  // above already treats `''` as absent for exactly this reason — warning about it on every build,
  // forever, would train users to ignore the sink.
  const rawCommit = (options.commit ?? env.BUGSEE_BUILD_COMMIT ?? '').trim();
  const override = resolveCommitOverride(options.commit, env);
  if (options.enabled === false) {
    // BEFORE the malformed-commit notice below: with detection off nothing is detected, so "falling
    // back to the detected commit" would be a promise this path cannot keep.
    // OFF MEANS OFF — no metadata at all, not even an explicitly configured commit.
    //
    // The alternative (honour an explicit `commit` anyway) was tried and reverted: the plugin layer
    // short-circuits before ever calling this function, so the two surfaces answered the same
    // configuration differently and two green tests pinned contradictory semantics. One option, one
    // meaning. A caller who wants the commit recorded leaves `vcs` alone and sets `commit`.
    return undefined;
  }
  if (rawCommit !== '' && override === undefined) {
    // The claim that this is "something the build log can say out loud" is only true if it is said.
    notice(
      `ignoring the configured commit ${JSON.stringify(rawCommit)}: expected 7-64 hex characters, ` +
        'so the backend would have discarded it. Falling back to the detected commit, if any.',
    );
  }
  const run = options.run ?? runBugseeCli;

  const resolved = await runResolver(run, projectRoot);
  const metadata: VcsMetadata = { ...resolved };

  if (override !== undefined) {
    // An explicit SHA skips the dirty gate: the caller asserted this specific commit describes this
    // specific build, which is the whole point of the escape hatch (a CI that builds from an artifact
    // rather than a checkout has no working tree to judge).
    metadata.commit_sha = override;
  } else if (metadata.commit_sha !== undefined && options.allowDirtyCommit !== true) {
    const checkDirty = options.checkDirty ?? isWorkingTreeDirty;
    let isDirty: boolean | undefined;
    try {
      isDirty = await checkDirty(projectRoot);
    } catch {
      isDirty = undefined; // a probe that threw tells us nothing; see below
    }
    // ONLY a definite `true` drops the SHA. `undefined` keeps it, because "we could not tell" is the
    // normal state of the most common deployment there is — a CI container with no `git` binary and no
    // `.git` directory, whose SHA came from the CI provider's env var and is entirely trustworthy.
    if (isDirty === true) {
      const listChanged = options.listChanged ?? listChangedFiles;
      const readHead = options.readHead ?? readHeadSha;
      // A `provider` is set by the CLI ONLY on its CI-env branches (GITHUB_SHA, CI_COMMIT_SHA,
      // BITBUCKET_COMMIT); the local-git fallback emits none. So it is the marker for "this SHA was
      // handed to us by the CI platform, not derived from the tree".
      const fromCi = metadata.provider !== undefined;
      // Independent git probes, each with its own budget: run them side by side.
      const [files, head] = await Promise.all([
        settle(() => listChanged(projectRoot)),
        fromCi ? settle(() => readHead(projectRoot)) : Promise.resolve(undefined),
      ]);
      const changed = describeChangedFiles(files);
      if (head !== undefined && sameCommit(metadata.commit_sha, head)) {
        // The runner checked out exactly this commit and a build step then rewrote tracked files
        // (env files, changelogs, version stamps) — routine on CI, and dropping the SHA there lost it
        // on every such build. The SHA is what was checked out, so keep it and say what differs.
        notice(
          `the working tree has uncommitted changes to tracked files (${changed}), but the commit ` +
            'comes from the CI provider and matches the checked-out HEAD, so it was recorded anyway. ' +
            'The original source shown for a crash frame may differ in the changed files. ' +
            'Commit the generated files to avoid this, or pass allowDirtyCommit: true to skip the dirty-tree ' +
            'check entirely (which also skips the check that the commit is the checked-out HEAD).',
        );
      } else {
        delete metadata.commit_sha;
        // `base_sha` is the same kind of claim about the same tree, so it goes with it.
        delete metadata.base_sha;
        const why = !fromCi
          ? 'the original source shown for a crash frame would not have matched what was built'
          : head === undefined
            ? 'the CI-provided commit could not be compared with the local HEAD'
            : 'the CI-provided commit is not the checked-out HEAD';
        notice(
          `the working tree has uncommitted changes to tracked files (${changed}), so no commit was ` +
            `recorded for this build (${why}). ${ESCAPE_HATCHES}`,
        );
      }
    }
  }

  return Object.keys(metadata).length === 0 ? undefined : metadata;
}

/** Await a probe, treating a throw as "unknown" — the resolver's never-throws contract. */
async function settle<T>(probe: () => Promise<T | undefined>): Promise<T | undefined> {
  try {
    return await probe();
  } catch {
    return undefined;
  }
}

/** Spawn the canonical resolver and parse its stdout. Any failure at all resolves to `{}`. */
async function runResolver(run: RunCli, projectRoot: string): Promise<VcsMetadata> {
  let stdout: string;
  try {
    const result = await run(['vcs-metadata', '--working-dir', projectRoot], {
      // No token is PASSED: `vcs-metadata` performs no network I/O, so it needs no credentials. (The
      // child still inherits the ambient environment, which is the same binary's own anyway.)
      cwd: projectRoot,
      timeoutMs: VCS_TIMEOUT_MS,
    });
    stdout = result.stdout;
  } catch {
    // Not installed, an old CLI without the subcommand, a non-zero exit, a timeout. The plugin's whole
    // contract is that build tooling degrades to doing nothing rather than failing the build.
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return {};
  }
  // A plain object is the only shape the contract allows. The two arms that CHANGE the outcome are the
  // array (typeof 'object', spreads into numeric keys) and the string (spreads into per-character keys);
  // `null`/number/boolean spread to `{}` and would be filtered by the emptiness check below anyway, so
  // they are named here for intent, not for effect — the tests say the same.
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {};
  }
  return parsed as VcsMetadata;
}
