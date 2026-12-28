import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { shardIds } from './e2e-shards';

// The CI gate is split into parallel jobs (.github/workflows/ci.yml): the coverage gate sharded by package, the e2e suites
// by package and test file, and two aggregator jobs carrying the names branch protection requires. Splitting is where a
// check gets silently DROPPED — a package left out of every shard, a test file a "rest" shard excludes but no named shard
// runs, a job the aggregator does not wait for. Each of those would stay green while testing strictly less, so this pins
// the tables: every package is in exactly one shard, every rest excludes exactly what its siblings take, and the
// aggregators need every job and fail on anything but success.
const root = fileURLToPath(new URL('../../../', import.meta.url));
const read = (path: string): string => readFileSync(join(root, path), 'utf8');

interface Step {
  id?: string;
  name?: string;
  run?: string;
  uses?: string;
  if?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
  'timeout-minutes'?: number;
  'continue-on-error'?: unknown;
}
interface Job {
  name: string;
  'timeout-minutes'?: number;
  if?: string;
  'continue-on-error'?: unknown;
  needs?: string[];
  strategy?: { 'fail-fast'?: boolean; matrix: { include: Array<Record<string, string>> } };
  steps: Step[];
}
interface Workflow {
  jobs: Record<string, Job>;
}

const workflow = (): Workflow => parse(read('.github/workflows/ci.yml')) as Workflow;

/** Workspace packages (packages/*) by name, with their scripts. */
function workspace(): Map<string, { dir: string; scripts: Record<string, string> }> {
  const out = new Map<string, { dir: string; scripts: Record<string, string> }>();
  for (const dir of readdirSync(join(root, 'packages'))) {
    const manifest = join(root, 'packages', dir, 'package.json');
    if (!existsSync(manifest)) continue;
    const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as {
      name: string;
      scripts?: Record<string, string>;
    };
    out.set(pkg.name, { dir: join('packages', dir), scripts: pkg.scripts ?? {} });
  }
  return out;
}

/** `--filter=a --filter=!b` → { include: [a], exclude: [b] }. Anything else throws. */
function parseFilters(filter: string): { include: string[]; exclude: string[] } {
  const include: string[] = [];
  const exclude: string[] = [];
  for (const token of filter.split(/\s+/).filter(Boolean)) {
    const m = /^--filter=(!?)(@[\w-]+\/[\w-]+)$/.exec(token);
    if (!m) throw new Error(`not a --filter=<package>: ${token}`);
    (m[1] ? exclude : include).push(m[2] as string);
  }
  return { include, exclude };
}

/** A shard's vitest args → the files it names, or the files it `--exclude`s. Mixing the two throws. */
function parseArgs(args: string): { files: string[]; excludes: string[] } {
  const tokens = args.split(/\s+/).filter(Boolean);
  const files: string[] = [];
  const excludes: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] as string;
    if (token === '--exclude') {
      const file = tokens[++i];
      if (file === undefined) throw new Error('--exclude without a file');
      excludes.push(file);
    } else if (token.startsWith('-')) {
      throw new Error(`unexpected option ${token}`);
    } else {
      files.push(token);
    }
  }
  if (files.length > 0 && excludes.length > 0)
    throw new Error(`mixes files and --exclude: ${args}`);
  for (const file of [...files, ...excludes]) {
    if (!/^test\/[\w.-]+\.e2e\.ts$/.test(file))
      throw new Error(`not a plain test file path: ${file}`);
  }
  return { files, excludes };
}

/** The packages `turbo run <task> <filter>` would run the task in (a real script, not turbo's `<NONEXISTENT>`). */
function turboSelects(task: string, filter: string): string[] {
  const run = spawnSync(
    'pnpm',
    ['exec', 'turbo', 'run', task, ...filter.split(/\s+/).filter(Boolean), '--dry=json'],
    {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, TURBO_TELEMETRY_DISABLED: '1' },
    },
  );
  if (run.status !== 0) throw new Error(`turbo --dry failed: ${run.stderr}`);
  const dry = JSON.parse(run.stdout) as {
    tasks: Array<{ package: string; task: string; command: string }>;
  };
  return dry.tasks
    .filter((t) => t.task === task && t.command !== '<NONEXISTENT>')
    .map((t) => t.package);
}

/**
 * The e2e files a package's `test:e2e` runs, relative to it: vitest's (`include: ['test/**\/*.e2e.ts']`), or, for
 * @bugsee/bun, `bun test ./bun-test` (every `*.test.ts` under bun-test/). A package with neither is an error, not "none".
 */
function e2eFiles(pkgDir: string): string[] {
  const under = (dir: string, suffix: string) =>
    existsSync(join(pkgDir, dir))
      ? (readdirSync(join(pkgDir, dir), { recursive: true }) as string[])
          .filter((f) => f.endsWith(suffix))
          .map((f) => `${dir}/${f}`)
      : [];
  const files = [...under('test', '.e2e.ts'), ...under('bun-test', '.test.ts')];
  if (files.length === 0) throw new Error(`${pkgDir}: no e2e files`);
  return files;
}

/** The Playwright engines a source file imports as VALUES (`type` imports launch nothing). */
function enginesOf(source: string): string[] {
  const engines: string[] = [];
  for (const m of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*'playwright'/g)) {
    for (const name of (m[1] as string).split(',').map((n) => n.trim())) {
      if (/^(chromium|firefox|webkit)$/.test(name)) engines.push(name);
    }
  }
  return engines;
}

/** The suites a file imports (a split suite's files hold nothing but that import). */
const suitesOf = (source: string): string[] =>
  [...source.matchAll(/import '\.\/([\w.-]+\.suite)';/g)].map((m) => `test/${m[1]}.ts`);

const PLANNED = '@bugsee/instrumentation-tests';

const sorted = (xs: Iterable<string>): string[] => [...xs].sort();

/** Runs an aggregator's step script with `needs` as given, returning the exit status. */
function aggregate(job: Job, needs: Record<string, { result: string }>): number | null {
  const step = job.steps.find((s) => s.run !== undefined) as Step;
  const run = spawnSync('bash', ['-e', '-c', step.run as string], {
    encoding: 'utf8',
    env: { ...process.env, NEEDS: JSON.stringify(needs) },
  });
  return run.status;
}

describe('CI shards (.github/workflows/ci.yml)', () => {
  it('coverage: every package with test:coverage is in exactly one shard; rest excludes exactly the named shards', () => {
    const job = workflow().jobs.coverage as Job;
    expect(job.strategy?.['fail-fast']).toBe(false);
    expect(job.steps.map((s) => s.run)).toContain(
      `pnpm exec turbo run test:coverage \${{ matrix.filter }}`,
    );
    const shards = job.strategy?.matrix.include ?? [];
    const parsed = shards.map((s) => ({ shard: s.shard, ...parseFilters(s.filter as string) }));
    const rest = parsed.filter((s) => s.include.length === 0);
    expect(rest).toHaveLength(1);
    const named = parsed.filter((s) => s.include.length > 0);
    for (const s of named) expect(s.exclude, `${s.shard} mixes include and exclude`).toEqual([]);
    const taken = named.flatMap((s) => s.include);
    expect(new Set(taken).size, 'a package is in two shards').toBe(taken.length);
    expect(sorted(rest[0]?.exclude ?? [])).toEqual(sorted(taken));

    const covered = sorted(
      [...workspace()].filter(([, p]) => p.scripts['test:coverage']).map(([n]) => n),
    );
    for (const name of taken) expect(covered, `${name} has no test:coverage`).toContain(name);

    // And what turbo ACTUALLY selects for each shard's filter: together, every package exactly once.
    const selected = shards.flatMap((s) => turboSelects('test:coverage', s.filter as string));
    expect(new Set(selected).size, 'turbo runs a package in two shards').toBe(selected.length);
    expect(sorted(selected)).toEqual(covered);
  });

  it('e2e: every package with test:e2e is in the table; each rest excludes exactly its siblings` files', () => {
    const job = workflow().jobs['e2e-suite'] as Job;
    expect(job.strategy?.['fail-fast']).toBe(false);
    // Two steps (#976): arguments after `--` enter the hash of EVERY turbo task, dependencies included, so one command built every
    // dependency from scratch in every shard. The build step has none (it hits the cache the `build` job saves); `--only` then
    // runs the suite alone, and the order below is what guarantees its dependencies are built.
    const runs = job.steps.map((s) => s.run);
    const build = runs.indexOf(`pnpm exec turbo run build --filter=\${{ matrix.package }}^...`);
    const suite = runs.indexOf(
      `pnpm exec turbo run test:e2e --only --filter=\${{ matrix.package }} -- \${{ matrix.args }}`,
    );
    expect(build, 'the dependencies are not built').toBeGreaterThanOrEqual(0);
    expect(suite, 'the suite is not run after them').toBeGreaterThan(build);
    // `--only` also drops anything else `test:e2e` depends on: it must depend on the builds alone, in the root turbo.json and in
    // every package's (a package's own `dependsOn` would override the root's)
    type Turbo = { tasks: Record<string, { dependsOn?: string[] } | undefined> };
    const turbo = JSON.parse(read('turbo.json')) as Turbo;
    expect(turbo.tasks['test:e2e']?.dependsOn).toEqual(['^build']);
    for (const { dir } of workspace().values()) {
      if (!existsSync(join(root, dir, 'turbo.json'))) continue;
      // turbo.json allows comments (here: whole lines only)
      const own = JSON.parse(read(`${dir}/turbo.json`).replace(/^\s*\/\/.*$/gm, '')) as Turbo;
      for (const task of ['test:e2e', 'build']) {
        expect(own.tasks[task]?.dependsOn, `${dir}: ${task}.dependsOn`).toBeUndefined();
      }
    }
    const ws = workspace();
    const shards = job.strategy?.matrix.include ?? [];
    expect(new Set(shards.map((s) => s.shard)).size).toBe(shards.length);
    const byPackage = new Map<string, Array<{ files: string[]; excludes: string[] }>>();
    for (const s of shards) {
      expect(Object.keys(s).sort()).toEqual(['args', 'browsers', 'package', 'shard']);
      expect(s.browsers).toMatch(/^((chromium|firefox|webkit)( (chromium|firefox|webkit))*)?$/);
      const list = byPackage.get(s.package as string) ?? [];
      list.push(parseArgs(s.args as string));
      byPackage.set(s.package as string, list);
    }
    const e2ePackages = sorted([...ws].filter(([, p]) => p.scripts['test:e2e']).map(([n]) => n));
    expect(sorted(byPackage.keys())).toEqual(e2ePackages);

    // The instrumentation files are spread by test/e2e-shards.ts from the job's NAME (e2e-shards.test.ts holds that every file is
    // in exactly one shard): its jobs take no arguments, are named exactly as the plan's shards, and hand the name over.
    const planned = shards.filter((s) => s.package === PLANNED);
    expect(planned.map((s) => s.shard)).toEqual(shardIds());
    for (const s of planned) expect(s.args, `${s.shard} narrows its shard`).toBe('');
    expect(job.steps.find((s) => s.name?.startsWith('E2E suites'))?.env).toEqual({
      E2E_SHARD: '${{ matrix.shard }}',
    });
    type Task = { passThroughEnv?: string[] };
    expect((turbo.tasks['test:e2e'] as Task).passThroughEnv, 'turbo drops E2E_SHARD').toContain(
      'E2E_SHARD',
    );
    byPackage.delete(PLANNED);

    for (const [name, list] of byPackage) {
      const dir = ws.get(name)?.dir as string;
      const whole = list.filter((a) => a.files.length === 0 && a.excludes.length === 0);
      if (whole.length > 0) {
        expect(list, `${name} runs whole AND sharded`).toHaveLength(1);
        continue;
      }
      const rests = list.filter((a) => a.excludes.length > 0);
      expect(rests, `${name} needs exactly one --exclude (rest) shard`).toHaveLength(1);
      const files = list.flatMap((a) => a.files);
      expect(new Set(files).size, `${name}: a file is in two shards`).toBe(files.length);
      for (const file of files)
        expect(existsSync(join(root, dir, file)), `${name}/${file}`).toBe(true);
      expect(sorted(rests[0]?.excludes ?? [])).toEqual(sorted(files));
    }
  });

  // source-maps is one suite run in parts: a block with no part, or a part with no file, would run nowhere.
  it('e2e: every block of the split source-maps suite is in a part, and every part has its file', () => {
    const dir = 'packages/nextjs-e2e/test';
    const suite = read(`${dir}/source-maps.suite.ts`);
    expect(suite.match(/^describe\b/gm), 'a block that runs in every part').toBeNull();
    const used = [...suite.matchAll(/^inPart\((\d+)\)/gm)].map((m) => Number(m[1]));
    // a tag anywhere else (indented, or with a computed number) is one this cannot check
    expect(suite.replace(/^\s*\/\/.*$/gm, '').match(/(?<!const )\binPart\b\s*[(.]/g)).toHaveLength(
      used.length,
    );
    const wrappers = readdirSync(join(root, dir))
      .map((f) => /^source-maps\.(\d+)\.e2e\.ts$/.exec(f)?.[1])
      .filter((n): n is string => n !== undefined)
      .map(Number);
    expect(used.length).toBeGreaterThanOrEqual(wrappers.length);
    expect(sorted([...new Set(used)].map(String))).toEqual(sorted(wrappers.map(String)));
    for (const n of wrappers)
      expect(read(`${dir}/source-maps.${n}.e2e.ts`)).toContain("import './source-maps.suite';");
  });

  it('e2e: every shard installs each browser engine its files launch', () => {
    const job = workflow().jobs['e2e-suite'] as Job;
    const ws = workspace();
    let launching = 0;
    for (const s of job.strategy?.matrix.include ?? []) {
      const dir = ws.get(s.package as string)?.dir as string;
      const { files } = parseArgs(s.args as string);
      // A package's rest (or whole) shard is where a NEW file lands first, so it installs every engine the package uses; so does
      // a planned shard, whose files are not listed here.
      const runs = files.length > 0 ? files : e2eFiles(join(root, dir));
      const needed = new Set(
        runs
          .flatMap((f) => [f, ...suitesOf(read(join(dir, f)))])
          .flatMap((f) => enginesOf(read(join(dir, f)))),
      );
      if (needed.size > 0) launching += 1;
      const installed = (s.browsers as string).split(' ').filter(Boolean);
      for (const engine of needed) {
        expect(installed, `${s.shard} launches ${engine} but does not install it`).toContain(
          engine,
        );
      }
    }
    expect(launching, 'no shard launches a browser: the scan reads nothing').toBeGreaterThan(1);
  });

  // tsc is split in two by package: a package in neither half would go unchecked with every job green.
  it('tsc: the two jobs together typecheck every package exactly once', () => {
    const job = workflow().jobs.tsc as Job;
    expect(job.strategy?.['fail-fast']).toBe(false);
    expect(job.steps.map((s) => s.run)).toContain('pnpm typecheck ${{ matrix.filter }}');
    expect(
      (JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts.typecheck,
    ).toBe('turbo run typecheck');
    const shards = job.strategy?.matrix.include ?? [];
    expect(shards.map((s) => s.shard)).toEqual(['a', 'rest']);
    const [a, rest] = shards.map((s) => parseFilters(s.filter as string));
    expect(a?.exclude).toEqual([]);
    expect(rest?.include).toEqual([]);
    expect(sorted(rest?.exclude ?? [])).toEqual(sorted(a?.include ?? []));
    const selected = shards.flatMap((s) => turboSelects('typecheck', s.filter as string));
    expect(new Set(selected).size, 'turbo checks a package in both halves').toBe(selected.length);
    const all = turboSelects('typecheck', '');
    expect(all.length, 'the unfiltered run selects nothing').toBeGreaterThan(40);
    expect(sorted(selected)).toEqual(sorted(all));
  });

  // #772: the Node 24 lane is only worth anything while it really runs Node 24 and really runs the unit tests: dropping `node-version`
  // would fall back to the setup action's Node 22 default and leave every check green, which is the blind spot the lane closes.
  it('the unit-node24 lane runs every package unit test on Node 24, and no other job leaves the toolchain Node', () => {
    const { jobs } = workflow();
    const lane = jobs['unit-node24'] as Job;
    const setup = lane.steps.find((step) => step.uses === './.github/actions/setup');
    expect(setup?.with?.['node-version']).toBe('24');
    // `--concurrency=2` (#814): bounded, not serial (a re-pinned `1` would hide a regression) and not turbo's default of 10 (about 30 CPU-bound vitest
    // workers on a 4-vCPU runner starved the linearity guards 20-45x: stack-reflow.test.ts timed out at 180 s).
    expect(lane.steps.map((step) => step.run).filter(Boolean)).toEqual([
      'pnpm exec turbo run test --concurrency=2 ${{ matrix.filter }}',
    ]);
    // split by package: `rest` excludes exactly what the named shard takes, and turbo selects each package exactly once
    expect(lane.strategy?.['fail-fast']).toBe(false);
    const shards = lane.strategy?.matrix.include ?? [];
    const parsed = shards.map((s) => parseFilters(s.filter as string));
    expect(shards.map((s) => s.shard)).toEqual(['a', 'b', 'rest']);
    const named = parsed.slice(0, 2);
    for (const shard of named) expect(shard.exclude).toEqual([]);
    expect(parsed[2]?.include).toEqual([]);
    expect(sorted(parsed[2]?.exclude ?? [])).toEqual(sorted(named.flatMap((s) => s.include)));
    const selected = shards.flatMap((s) => turboSelects('test', s.filter as string));
    expect(new Set(selected).size, 'turbo runs a package in two shards').toBe(selected.length);
    const all = turboSelects('test', '');
    expect(all.length, 'the unfiltered run selects nothing').toBeGreaterThan(40);
    expect(sorted(selected)).toEqual(sorted(all));
    for (const [id, job] of Object.entries(jobs)) {
      if (id === 'unit-node24') continue;
      for (const step of job.steps) {
        expect(step.with?.['node-version'], `${id}: a Node override`).toBeUndefined();
      }
    }
    expect(read('.github/actions/setup/action.yml')).toContain("default: '>=22.23.4 <23'");
    // ...and the action really hands that input to setup-node (a hardcoded version there would run every lane on Node 22)
    const action = parse(read('.github/actions/setup/action.yml')) as { runs: { steps: Step[] } };
    const node = action.runs.steps.find((step) => step.uses?.startsWith('actions/setup-node@'));
    expect(node?.with?.['node-version']).toBe('${{ inputs.node-version }}');
  });

  // A merged or closed pull request's run is of no use to anyone and holds runners. A second workflow with CI's concurrency group
  // cancels it, with no token permission at all; the group names the PULL REQUEST's ref, so a run of `main` can never be in it.
  it('closing a pull request cancels its CI run, and only that', () => {
    const ci = parse(read('.github/workflows/ci.yml')) as {
      name: string;
      concurrency: { group: string };
    };
    const cancel = parse(read('.github/workflows/cancel-closed.yml')) as {
      on: unknown;
      permissions: unknown;
      concurrency: { group: string; 'cancel-in-progress': boolean };
      jobs: Record<string, Job>;
    };
    expect(ci.concurrency.group).toBe('ci-${{ github.workflow }}-${{ github.ref }}');
    expect(cancel.concurrency).toEqual({
      group: `ci-${ci.name}-refs/pull/\${{ github.event.pull_request.number }}/merge`,
      'cancel-in-progress': true,
    });
    expect(cancel.on).toEqual({ pull_request: { types: ['closed'] } });
    expect(cancel.permissions).toEqual({});
    // nothing of the pull request is checked out or run, and no job widens the permissions: the whole job table, as written
    expect(cancel.jobs).toEqual({
      cancel: {
        name: expect.any(String),
        'runs-on': 'ubuntu-latest',
        'timeout-minutes': 5,
        steps: [{ name: expect.any(String), run: 'true' }],
      },
    });
  });

  // The e2e shards reuse cached builds (#976), so a file that shapes a build but is in no build's hash would leave a stale dist
  // under test. A package's own files are hashed; one it imports from the repository's root must be a global dependency.
  it('every root file a build config imports is in turbo`s global dependencies', () => {
    const global = (JSON.parse(read('turbo.json')) as { globalDependencies: string[] })
      .globalDependencies;
    const imported = new Set<string>();
    for (const { dir } of workspace().values()) {
      for (const file of readdirSync(join(root, dir))) {
        if (!/\.config\.(ts|mts|js|mjs|cjs)$/.test(file) || file.startsWith('vitest')) continue;
        for (const m of read(`${dir}/${file}`).matchAll(/from\s+'\.\.\/\.\.\/([^']+)'/g)) {
          const target = m[1] as string;
          if (target.startsWith('packages/')) continue;
          imported.add(existsSync(join(root, target)) ? target : `${target}.ts`);
        }
      }
    }
    expect([...imported], 'the scan reads nothing').toContain('tsup.config.base.ts');
    for (const file of imported) expect(global, `${file} is not hashed`).toContain(file);
  });

  it('the aggregators keep the required names and need every other job', () => {
    const { jobs } = workflow();
    expect(jobs.check?.name).toBe('Lint · Typecheck · Cycles · Coverage');
    expect(jobs.e2e?.name).toBe('E2E (node · bun · real frameworks)');
    const needed: string[] = [];
    for (const id of ['check', 'e2e'] as const) {
      const job = jobs[id] as Job;
      expect(job.if).toBe('always()');
      needed.push(...(job.needs ?? []));
    }
    // `build` is both gates': every other job is one gate's alone
    expect(jobs.e2e?.needs).toEqual(['build', 'e2e-suite']);
    expect(jobs.check?.needs).toContain('build');
    expect(jobs.check?.needs?.some((id) => id.startsWith('e2e'))).toBe(false);
    expect(sorted([...new Set(needed)])).toEqual(
      sorted(Object.keys(jobs).filter((id) => id !== 'check' && id !== 'e2e')),
    );
    // no other job may carry a required name (it would satisfy the requirement on its own)
    for (const [id, job] of Object.entries(jobs)) {
      if (id === 'check' || id === 'e2e') continue;
      expect([jobs.check?.name, jobs.e2e?.name]).not.toContain(job.name);
    }
  });

  // Round 15: a step that may fail and the job still pass (`continue-on-error`), or a test step a condition skips for some shards
  // (`if: matrix.shard != 'bun'`), is a check dropped while every table above still holds. Neither is allowed anywhere in the gate's
  // jobs; the only step conditions are the ones listed here, each for a step that runs no check.
  const ALLOWED_STEP_IFS: Readonly<Record<string, string>> = {
    "e2e-suite/Install Playwright's browsers (${{ matrix.browsers }})": "matrix.browsers != ''", // a shard that launches none
    'e2e-suite/Release the harness ports': 'always()', // cleanup, also after a failure
    // #605 install caches: none runs a check. Staging and saving also run after a FAILED install, on purpose, so the apt
    // archives it did download are kept for the next run; they cannot mask that failure (the install step above fails the job).
    'e2e-suite/Playwright cache key (${{ matrix.browsers }})': "matrix.browsers != ''",
    'e2e-suite/Restore Playwright browsers and apt archives': "matrix.browsers != ''",
    'e2e-suite/Stage apt archives for the cache':
      "always() && steps.pw-key.outputs.key != '' && matrix.browsers != '' && steps.pw-cache.outputs.cache-hit != 'true'",
    'e2e-suite/Save Playwright browsers and apt archives':
      "success() && matrix.browsers != '' && steps.pw-cache.outputs.cache-hit != 'true' && steps.pw-stage.outputs.complete == 'true'",
    'e2e-suite/Save partial Playwright cache after a failed install':
      "failure() && steps.pw-key.outputs.key != '' && matrix.browsers != '' && steps.pw-cache.outputs.cache-hit != 'true' && steps.pw-stage.outputs.worthwhile == 'true'",
    // PR metrics (pr-metrics.yml): report this shard's coverage even when a threshold failed. They run MORE often, never less, and
    // cannot mask a failure: the test step above still fails the job.
    'coverage/Collect coverage metrics': '${{ !cancelled() }}',
    'coverage/Upload coverage metrics': '${{ !cancelled() }}',
  };

  // The PR-metrics steps (pr-metrics.yml) run no check: a failure there (artifact storage down, a malformed report) must not fail the
  // gate, so they alone may `continue-on-error`. Anything else may not.
  const ALLOWED_CONTINUE_ON_ERROR = [
    'coverage/Collect coverage metrics',
    'coverage/Upload coverage metrics',
    'typecheck/Collect package size metrics',
    'typecheck/Upload package size metrics',
  ];

  it('no job or step can pass without running: no continue-on-error, no condition but the listed ones', () => {
    const { jobs } = workflow();
    const tolerant: string[] = [];
    const conditions: Record<string, string> = {};
    for (const [id, job] of Object.entries(jobs)) {
      expect(job['continue-on-error'], `${id}: continue-on-error`).toBeUndefined();
      // only the aggregators are conditional (always(): they must run to fail on a failed job)
      if (id === 'check' || id === 'e2e') expect(job.if).toBe('always()');
      else expect(job.if, `${id}: a job-level if`).toBeUndefined();
      for (const step of job.steps) {
        const label = `${id}/${step.name ?? step.uses ?? step.run}`;
        if (step['continue-on-error'] !== undefined) {
          expect(step['continue-on-error'], `${label}: continue-on-error`).toBe(true);
          tolerant.push(label);
        }
        if (step.if !== undefined) conditions[label] = step.if;
      }
    }
    expect(tolerant.sort()).toEqual(ALLOWED_CONTINUE_ON_ERROR);
    expect(conditions).toEqual(ALLOWED_STEP_IFS);
  });

  // #605: the Playwright cache. Nothing else would notice Restore and Save drifting apart (actions/cache versions an entry by its
  // paths, so a mismatch is a silent permanent miss), a failed run saving under the FINAL key (it would become an exact hit that is
  // never completed), or the install step's worst case outgrowing its timeout-minutes.
  it('the Playwright cache restores and saves the same paths and key, and a failed run never takes the final key', () => {
    const steps = workflow().jobs['e2e-suite']?.steps ?? [];
    const named = (n: string) => steps.find((x) => x.name?.startsWith(n));
    const restore = named('Restore Playwright browsers');
    const save = named('Save Playwright browsers');
    const partial = named('Save partial Playwright');
    const stage = steps.findIndex((x) => x.name?.startsWith('Stage apt archives'));
    expect(restore?.with?.path).toContain('~/.cache/ms-playwright');
    expect(restore?.with?.path).toContain('~/.cache/bugsee-apt-archives');
    expect(save?.with?.path).toBe(restore?.with?.path);
    expect(partial?.with?.path).toBe(restore?.with?.path);
    expect(save?.with?.key).toBe(restore?.with?.key);
    const keyRun = steps.find((x) => x.name?.startsWith('Playwright cache key'))?.run ?? '';
    const emitted = (k: string) => new RegExp(`echo "${k}=([^"]+)"`).exec(keyRun)?.[1] ?? '';
    const [completePrefix, partialPrefix] = (restore?.with?.['restore-keys'] ?? '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    // restore order: the COMPLETE-entry prefix first, the partial one last, each from its own output
    expect(completePrefix).toContain('steps.pw-key.outputs.complete_prefix');
    expect(partialPrefix).toContain('steps.pw-key.outputs.partial_prefix');
    expect(restore?.with?.['restore-keys']?.split('\n').filter((l) => l.trim()).length).toBe(2);
    expect(restore?.with?.key).toBe('${{ steps.pw-key.outputs.key }}');
    expect(save?.with?.key).toBe(restore?.with?.key);
    expect(partial?.with?.key).toBe('${{ steps.pw-key.outputs.partial_key }}');
    // distinct prefixes: no complete key or prefix can match a partial one, and the other way round
    const completeKey = emitted('key');
    const partialKey = emitted('partial_key');
    expect(completeKey.startsWith(emitted('complete_prefix'))).toBe(true);
    expect(partialKey.startsWith(emitted('partial_prefix'))).toBe(true);
    expect(partialKey.startsWith(emitted('complete_prefix'))).toBe(false);
    expect(completeKey.startsWith(emitted('partial_prefix'))).toBe(false);
    for (const prefix of [emitted('complete_prefix'), emitted('partial_prefix')]) {
      for (const part of ['${version}', '${ImageOS}', '${browsers}'])
        expect(prefix).toContain(part);
      expect(prefix).not.toContain('${ImageVersion}');
    }
    expect(completeKey).toContain('${ImageVersion}');
    // one partial slot per run attempt and set: run id + attempt, and NO shard (a shard would multiply ~1 GB entries)
    expect(partialKey).toContain('${GITHUB_RUN_ID}');
    expect(partialKey).toContain('${GITHUB_RUN_ATTEMPT}');
    expect(partialKey).not.toContain('shard');
    // no browser set's prefix may match another set's key (chromium-- must not restore chromium-firefox-webkit--)
    const withSet = (t: string, b: string) => t.replace('${browsers}', b);
    for (const [prefix, key] of [
      [emitted('complete_prefix'), completeKey],
      [emitted('partial_prefix'), partialKey],
    ] as const) {
      expect(withSet(key, 'chromium-firefox-webkit').startsWith(withSet(prefix, 'chromium'))).toBe(
        false,
      );
      expect(withSet(key, 'chromium').startsWith(withSet(prefix, 'chromium-firefox-webkit'))).toBe(
        false,
      );
    }
    // a partial is saved only when staging found enough new .debs
    expect(partial?.if).toContain("steps.pw-stage.outputs.worthwhile == 'true'");
    // the immutable complete entry is only published from a completely staged set
    expect(save?.if).toContain("steps.pw-stage.outputs.complete == 'true'");
    expect(steps[stage]?.id).toBe('pw-stage');
    expect(steps[stage]?.run).toBe('scripts/ci-stage-apt-archives.sh'); // the staging logic is behaviour-tested on its own
    expect(steps[stage]?.env?.MIN_NEW_DEBS).toMatch(/^[1-9]\d*$/);
    const install = steps.findIndex((x) => x.name?.startsWith('Install Playwright'));
    // the `steps.<id>.outputs` references must name real step ids (a rename would read as '' and silently drop the guards)
    expect(steps.find((x) => x.name?.startsWith('Playwright cache key'))?.id).toBe('pw-key');
    expect(restore?.id).toBe('pw-cache');
    // the version really is the last word of `playwright --version`, and CI runs the script's tested defaults
    expect(steps.find((x) => x.name?.startsWith('Playwright cache key'))?.run).toContain(
      "awk '{print $NF}'",
    );
    const e2e = steps.findIndex((x) => x.name?.startsWith('E2E suites'));
    expect(steps.findIndex((x) => x === save)).toBeLessThan(e2e); // a failing test must not turn the final save into a partial one
    expect(steps.findIndex((x) => x === partial)).toBeLessThan(e2e);
    expect(steps.find((x) => x.name?.startsWith('Playwright cache key'))?.run).toContain('exit 1'); // an unreadable version is not a key
    const keyStep = steps.findIndex((x) => x.name?.startsWith('Playwright cache key'));
    expect(keyStep).toBeLessThan(steps.findIndex((x) => x === restore));
    expect(steps.findIndex((x) => x === restore)).toBeLessThan(install);
    expect(steps[stage]?.if).toContain("steps.pw-key.outputs.key != ''");
    expect(partial?.if).toContain("steps.pw-key.outputs.key != ''");
    expect(steps[install]?.run?.indexOf('cp -n')).toBeLessThan(
      steps[install]?.run?.indexOf('scripts/ci-install-playwright.sh') ?? -1,
    );
    expect(steps[install]?.run).toMatch(
      /sudo cp -n .*bugsee-apt-archives.*\/var\/cache\/apt\/archives/,
    ); // the restored .debs are seeded
    expect(steps.findIndex((x) => x === partial)).toBeGreaterThan(stage);
    expect(stage).toBeGreaterThan(steps.findIndex((x) => x.name?.startsWith('Install Playwright')));
    expect(stage).toBeLessThan(steps.findIndex((x) => x === save));
  });

  it('a cold install on a slow mirror fits the install step, and the job outlives the step', () => {
    const job = workflow().jobs['e2e-suite'];
    const install = job?.steps.find((x) => x.name?.startsWith('Install Playwright'));
    const script = readFileSync(
      new URL('../../../scripts/ci-install-playwright.sh', import.meta.url),
      'utf8',
    );
    // the workflow's env wins over the script's default, exactly as at run time (an empty value is unset to `${VAR:-default}`)
    const knob = (name: string): number => {
      const v =
        install?.env?.[name] || new RegExp(`${name}=\\$\\{${name}:-(\\d+)\\}`).exec(script)?.[1];
      expect(Number.isFinite(Number(v)) && v !== undefined, `${name} must be readable`).toBe(true);
      return Number(v);
    };
    // Run 51088211557: ~100 kB/s for 140 MB of archives, progressing the whole time. Such a run must complete: the attempt is
    // only killed when it stalls (so it never is), and the step limit has to cover the whole slow download.
    const downloadSeconds = 140_000 / 100;
    const aptDpkgAndBrowsers = 600;
    const stalledAttempts = knob('MAX_ATTEMPTS') - 1;
    const stall = knob('STALL_TIMEOUT') + knob('KILL_GRACE');
    let backoff = 0;
    for (let n = 1; n <= stalledAttempts; n++) backoff += n * knob('BACKOFF');
    const lockWaits = knob('MAX_ATTEMPTS') * knob('LOCK_WAIT'); // contention before every attempt, the worst case
    const total =
      downloadSeconds + aptDpkgAndBrowsers + stalledAttempts * stall + backoff + lockWaits;
    const stepSeconds = (install?.['timeout-minutes'] ?? 0) * 60;
    expect(total).toBeLessThan(stepSeconds);
    // the job must outlive the step (else the job limit, not the step's, ends a slow run) with room for setup and the suites
    expect((job?.['timeout-minutes'] ?? 0) * 60).toBeGreaterThanOrEqual(stepSeconds + 25 * 60);
    // the stall window must be long enough not to mistake a slow phase for a stall (a wall-clock cap is what failed in #605)
    expect(knob('STALL_TIMEOUT')).toBeGreaterThanOrEqual(120);
    expect(knob('WATCH_POLL')).toBeLessThanOrEqual(knob('STALL_TIMEOUT') / 10); // the stall window is not coarsened by the probe interval
    expect(knob('KILL_GRACE')).toBeGreaterThan(0); // TERM gets a grace period before the KILL
    // the defaults CI runs, pinned: a quiet edit of any of them changes how long a slow install may stall or take
    expect([knob('STALL_TIMEOUT'), knob('WATCH_POLL'), knob('KILL_GRACE')]).toEqual([180, 5, 15]);
    expect(install?.env).not.toHaveProperty('STALL_TIMEOUT'); // CI runs the tested default
  });

  // Round 16: the gate's jobs run the steps of the repository's own composite actions too (`uses: ./.github/actions/setup`): a
  // `continue-on-error` on the setup action's `pnpm install --frozen-lockfile` dropped the lockfile check while the workflow above
  // stayed clean. The same rule holds inside every action; its only step conditions are its inputs' switches.
  const ALLOWED_ACTION_STEP_IFS: Readonly<Record<string, string>> = {
    'setup/Setup Bun': "inputs.bun == 'true'", // a toolchain the job asked for
    'setup/Restore the turbo build cache': "inputs.turbo-cache == 'true'", // a cache, never a check
    "setup/Restore the base commit's turbo build cache":
      "inputs.turbo-cache == 'true' && github.event_name == 'pull_request'", // likewise
  };
  const actionsDir = '.github/actions';

  it('no step of a local composite action can pass without running: no continue-on-error, no condition but the listed ones', () => {
    const names = readdirSync(join(root, actionsDir)).filter((name) =>
      existsSync(join(root, actionsDir, name, 'action.yml')),
    );
    expect(names.sort()).toEqual(['save-turbo-build-cache', 'setup']); // a new action is read too
    const conditions: Record<string, string> = {};
    for (const name of names) {
      const action = parse(read(`${actionsDir}/${name}/action.yml`)) as {
        'continue-on-error'?: unknown;
        runs: { using: string; steps: Step[] };
      };
      expect(action.runs.using).toBe('composite');
      expect(action.runs.steps.length).toBeGreaterThan(0);
      for (const step of action.runs.steps) {
        const label = `${name}/${step.name ?? step.uses ?? step.run}`;
        expect(step['continue-on-error'], `${label}: continue-on-error`).toBeUndefined();
        if (step.if !== undefined) conditions[label] = step.if;
      }
    }
    expect(conditions).toEqual(ALLOWED_ACTION_STEP_IFS);
    // Every local action is one the gate's jobs use (so its steps ARE part of the gate).
    const used = new Set(
      Object.values(workflow().jobs).flatMap((job) =>
        job.steps
          .map((step) => step.uses)
          .filter((uses): uses is string => uses?.startsWith('./') === true),
      ),
    );
    expect([...used].sort()).toEqual(names.map((name) => `./${actionsDir}/${name}`).sort());
  });

  // The first run on a new head finds nothing in the cache: the build runs once, in its own job, and every job that needs the
  // dists restores it from there. A job that `needs` a failed or cancelled build is SKIPPED, which GitHub lets a required check
  // pass as: hence both aggregators need `build` itself and the dependants, and count anything but success (the test below).
  it('one job builds and saves the cache; every job that runs turbo waits for it, and no condition runs one without it', () => {
    const { jobs } = workflow();
    const build = jobs.build as Job;
    expect(build.needs).toBeUndefined();
    expect(build.if).toBeUndefined();
    expect(build.steps.map((s) => s.run ?? s.uses)).toEqual([
      expect.stringMatching(/^actions\/checkout@/),
      './.github/actions/setup',
      'pnpm exec turbo run build',
      './.github/actions/save-turbo-build-cache',
    ]);
    const dependants = ['typecheck', 'tsc', 'coverage', 'harness-unit', 'unit-node24', 'e2e-suite'];
    for (const id of dependants) {
      expect(jobs[id]?.needs, id).toEqual(['build']);
      expect(jobs[id]?.if, id).toBeUndefined();
    }
    expect(sorted(Object.keys(jobs))).toEqual(
      sorted([...dependants, 'build', 'lint', 'check', 'e2e']), // `lint` runs nothing of turbo's: it does not wait
    );
    // the one save is the build job's, before any task whose result must not be cached
    const savers = Object.entries(jobs).filter(([, job]) =>
      job.steps.some((s) => s.uses === './.github/actions/save-turbo-build-cache'),
    );
    expect(savers.map(([id]) => id)).toEqual(['build']);
  });

  // A pull request's own cache scope is searched before `main`'s, so its older entry shadowed `main`'s newer one. `main`'s is
  // restored by its exact key besides: the base commit's, which no pull request run ever saves under (its `github.sha` is the
  // merge commit), and a restore writes nothing.
  it('a pull request also restores the base commit`s build cache, by that exact key alone', () => {
    const action = parse(read('.github/actions/setup/action.yml')) as { runs: { steps: Step[] } };
    const restores = action.runs.steps.filter((s) => s.uses?.startsWith('actions/cache/restore@'));
    expect(restores.map((s) => s.with)).toEqual([
      expect.objectContaining({ path: '.turbo/cache' }),
      {
        path: '.turbo/cache',
        key: "turbo-build-${{ runner.os }}-${{ hashFiles('pnpm-lock.yaml') }}-${{ github.event.pull_request.base.sha }}",
      },
    ]);
    // the same key the build job of the base branch's own run saved under
    const save = read('.github/actions/save-turbo-build-cache/action.yml');
    expect(save).toContain(
      "key: turbo-build-${{ runner.os }}-${{ hashFiles('pnpm-lock.yaml') }}-${{ github.sha }}",
    );
    expect(read('.github/workflows/ci.yml')).not.toContain('pull_request_target');
  });

  it('turbo`s global dependencies under vendor/ are the files a build reads, not its documentation', () => {
    const global = (JSON.parse(read('turbo.json')) as { globalDependencies: string[] })
      .globalDependencies;
    expect(sorted(global.filter((g) => g.startsWith('vendor/')))).toEqual([
      'vendor/rrweb-record/index.d.ts',
      'vendor/rrweb-record/package.json',
      'vendor/rrweb-record/record.js',
    ]);
    for (const file of global) {
      expect(existsSync(join(root, file)), file).toBe(true);
    }
    // ...and the same for the hash the packages that DEPEND on the recorder get: its own turbo.json limits the files read
    const own = JSON.parse(read('vendor/rrweb-record/turbo.json').replace(/^\s*\/\/.*$/gm, '')) as {
      extends: string[];
      tasks: { build: { inputs: string[] } };
    };
    expect(own.extends).toEqual(['//']);
    expect(sorted(own.tasks.build.inputs)).toEqual(['index.d.ts', 'package.json', 'record.js']);
    // a file added there is in no build's hash until it is listed above, or here as one no build reads
    const unread = /^(README\.md|LICENSE|turbo\.json|.*\.patch)$/;
    const files = readdirSync(join(root, 'vendor/rrweb-record'), { withFileTypes: true })
      .filter((entry) => entry.name !== 'node_modules' && entry.name !== '.turbo')
      .map((entry) => entry.name);
    expect(sorted(files.filter((file) => !unread.test(file)))).toEqual(
      sorted(own.tasks.build.inputs),
    );
  });

  it('an aggregator passes only when every needed job succeeded', () => {
    for (const id of ['check', 'e2e'] as const) {
      const job = workflow().jobs[id] as Job;
      expect(aggregate(job, { a: { result: 'success' }, b: { result: 'success' } })).toBe(0);
      for (const bad of ['failure', 'cancelled', 'skipped']) {
        expect(aggregate(job, { a: { result: 'success' }, b: { result: bad } }), bad).not.toBe(0);
      }
      expect(aggregate(job, {}), 'no needs at all').not.toBe(0);
    }
  });

  it('reads filters and args, rejecting anything it would misread', () => {
    expect(parseFilters('--filter=@a/b  --filter=!@c/d')).toEqual({
      include: ['@a/b'],
      exclude: ['@c/d'],
    });
    expect(() => parseFilters('--filter=@a/b...')).toThrow('not a --filter=<package>');
    expect(parseArgs('')).toEqual({ files: [], excludes: [] });
    expect(parseArgs('test/a.e2e.ts test/b.e2e.ts')).toEqual({
      files: ['test/a.e2e.ts', 'test/b.e2e.ts'],
      excludes: [],
    });
    expect(parseArgs('--exclude test/a.e2e.ts --exclude test/b.e2e.ts')).toEqual({
      files: [],
      excludes: ['test/a.e2e.ts', 'test/b.e2e.ts'],
    });
    expect(() => parseArgs('--exclude')).toThrow('--exclude without a file');
    expect(() => parseArgs('-t x')).toThrow('unexpected option -t');
    expect(() => parseArgs('test/a.e2e.ts --exclude test/b.e2e.ts')).toThrow('mixes files');
    expect(() => parseArgs('test/*.e2e.ts')).toThrow('not a plain test file path');
  });
});
