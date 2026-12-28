import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// `pnpm ci:local` exists to run the CI gate before pushing, so it is only worth anything while it runs the SAME commands. It was kept
// "in lockstep BY HAND" and drifted: it lacked `check:runtime-deps`, `check:dist-sourcemaps`, `check:dist-inlining` and `test:dist`,
// so a change could pass it and fail the gate; then it ran `test:unit` without the step's `BUGSEE_REQUIRE_OTEL3=1`, so the otel3 suite
// could skip silently where CI fails it. This compares the commands of the workflow's `check` gate, each WITH the environment its step
// sets, with the script's steps; and the e2e command and the browsers its e2e part installs with the ones CI runs and installs (the rest
// of the e2e job differs on purpose: the runner installs Bun and the browsers' Linux libraries, the script verifies a developer's machine).
// Since the gate was split into parallel jobs behind two aggregators (PR #329), the `check` gate is the jobs `lint`, `typecheck`,
// `coverage` and `harness-unit`, in that order (the aggregator `check` only reads their results), and the install is in the composite
// action .github/actions/setup. The script runs the shards unsharded: a shard's selection (`${{ matrix.filter }}`, `--filter=… -- …`)
// is dropped from the workflow's command; ci-shards.test.ts proves the shards together are the whole set.
const read = (path: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), 'utf8');

/** A command with the environment variables its step sets (none: `{}`). */
interface Command {
  run: string;
  env: Record<string, string>;
}

/**
 * The single-line `run:` commands of the workflow job `job`, in order, each with its step's `env:`. A multi-line `run: |` is returned as
 * `|`. A job-level `env:` throws: it applies to every step, and this reader would have to be taught to add it.
 */
function workflowRuns(yaml: string, job: string): Command[] {
  const lines = yaml.split('\n');
  const start = lines.indexOf(`  ${job}:`);
  if (start < 0) throw new Error(`no job ${job}`);
  const steps: Array<{ run?: string; env: Record<string, string> }> = [];
  let inEnv = false;
  for (const line of lines.slice(start + 1)) {
    if (/^ {2}\S/.test(line)) break; // the next job
    if (/^ {4}env:/.test(line)) throw new Error(`job ${job} sets a job-level env`);
    if (/^ {6}- /.test(line)) steps.push({ env: {} }); // a new step
    const step = steps.at(-1);
    if (step === undefined || /^\s*(#.*)?$/.test(line)) continue;
    if (inEnv) {
      const variable = /^ {10}([A-Za-z_][A-Za-z0-9_]*): '?([^']*)'?$/.exec(line);
      if (variable) {
        step.env[variable[1] as string] = variable[2] as string;
        continue;
      }
      inEnv = false;
    }
    if (/^ {8}env:\s*$/.test(line)) inEnv = true;
    const run = /^ {6}(?:- | {2})run: (.*)$/.exec(line);
    if (run) step.run = (run[1] as string).trim();
  }
  return steps.flatMap((step) =>
    step.run === undefined ? [] : [{ run: step.run, env: step.env }],
  );
}

/**
 * The commands of the script's `step "<name>" <command>` lines before the e2e part, as the workflow spells them; a leading
 * `env NAME=value …` is the step's environment.
 */
function scriptSteps(script: string): Command[] {
  const before = script.split('\nif [ "$RUN_E2E" -eq 1 ]')[0] as string;
  const steps: Command[] = [];
  for (const line of before.split('\n')) {
    const step = /^\s*step "[^"]*" (.*)$/.exec(line);
    if (!step) continue;
    let command = (step[1] as string).replace(/ \$FORCE$/, '');
    const env: Record<string, string> = {};
    const prefix = /^env((?: [A-Za-z_][A-Za-z0-9_]*=\S*)+) (.*)$/.exec(command);
    if (prefix) {
      for (const pair of (prefix[1] as string).trim().split(' ')) {
        const at = pair.indexOf('=');
        env[pair.slice(0, at)] = pair.slice(at + 1);
      }
      command = prefix[2] as string;
    }
    const wrapped = /^bash -c '(.*)'$/.exec(command);
    steps.push({ run: wrapped ? (wrapped[1] as string) : command, env });
  }
  return steps;
}

/** The jobs of the `check` gate, in the workflow's order (the aggregator `check` needs exactly these). */
const CHECK_JOBS = ['lint', 'typecheck', 'tsc', 'coverage', 'harness-unit'] as const;

/**
 * Jobs of the `check` aggregator that `scripts/ci-local.sh` deliberately does NOT run: a lane on ANOTHER Node major than the runner's 22
 * (`unit-node24`, #772). The script runs on whatever single Node the developer has, so it cannot be a second Node; it warns about a
 * differing major instead, and a developer reproduces the lane by running `pnpm exec turbo run test` under Node 24.
 */
const OTHER_NODE_LANES = ['unit-node24'] as const;

/** `build` only fills the cache the other jobs restore: its one command is the build step of `typecheck`, compared there. */
const PRIMING_JOBS = ['build'] as const;

/** A coverage shard's command, unsharded: the matrix's package filter dropped (the script runs every package). */
const unsharded = (command: Command): Command => ({
  ...command,
  run: command.run.replace(/ \$\{\{ matrix\.filter \}\}$/, ''),
});

/** The `run:` of the composite action's step named `name` (.github/actions/setup: the install every job runs). */
function actionRun(yaml: string, name: string): string {
  const lines = yaml.split('\n');
  const at = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  if (at < 0) throw new Error(`no step ${name}`);
  for (const line of lines.slice(at + 1)) {
    if (/^\s*- /.test(line)) break; // the next step
    const run = /^\s+run: (.+)$/.exec(line);
    if (run) return (run[1] as string).trim();
  }
  throw new Error(`step ${name} has no single-line run`);
}

/** The `browsers:` of every `e2e-suite` shard, as one sorted set (a shard with none contributes nothing). */
function shardBrowsers(yaml: string): string[] {
  const lines = yaml.split('\n');
  const start = lines.indexOf('  e2e-suite:');
  if (start < 0) throw new Error('no job e2e-suite');
  const all = new Set<string>();
  let shards = 0;
  for (const line of lines.slice(start + 1)) {
    if (/^ {2}\S/.test(line)) break;
    const browsers = /^ {12}browsers: '?([^'#]*)'?\s*(#.*)?$/.exec(line);
    if (!browsers) continue;
    shards += 1;
    for (const browser of (browsers[1] as string).trim().split(/\s+/)) {
      if (browser !== '') all.add(browser);
    }
  }
  if (shards === 0) throw new Error('no shard declares its browsers');
  return [...all].sort();
}

/** The script's e2e command (its `step "E2E suites …"`), as the workflow spells it unsharded. */
function scriptE2e(script: string): string {
  const step = /^\s*step "E2E suites[^"]*" (.*)$/m.exec(script);
  if (!step) throw new Error('no e2e step');
  return (step[1] as string).replace(/ \$FORCE$/, '');
}

/** The browsers a `playwright install [--with-deps] <browser>…` command line installs, sorted. */
function playwrightBrowsers(line: string): string[] {
  const install = /playwright install((?: [a-z-]+)+)/.exec(line);
  if (!install) throw new Error(`no playwright install in ${JSON.stringify(line)}`);
  return (install[1] as string)
    .trim()
    .split(' ')
    .filter((word) => !word.startsWith('--'))
    .sort();
}

describe('scripts/ci-local.sh runs what the CI `check` and `e2e` gates run', () => {
  const yaml = read('.github/workflows/ci.yml');
  const script = read('scripts/ci-local.sh');

  it('the aggregator `check` needs exactly the jobs compared here, in that order', () => {
    expect(/^ {2}check:\n(?: {4}.*\n)*? {4}needs: \[([^\]]*)\]/m.exec(yaml)?.[1]).toBe(
      [...PRIMING_JOBS, ...CHECK_JOBS, ...OTHER_NODE_LANES].join(', '),
    );
    const builds = workflowRuns(yaml, 'typecheck')[0];
    expect(PRIMING_JOBS.flatMap((job) => workflowRuns(yaml, job))).toEqual([builds]);
  });

  it('the same commands, in the same order, with the same environment (the install first)', () => {
    const ci: Command[] = [
      { run: actionRun(read('.github/actions/setup/action.yml'), 'Install dependencies'), env: {} },
      ...CHECK_JOBS.flatMap((job) => workflowRuns(yaml, job)).map(unsharded),
    ];
    // every check-gate command is one line: a multi-line one needs this test taught to read it
    expect(ci.map((c) => c.run)).not.toContain('|');
    expect(ci[0]?.run).toBe('pnpm install --frozen-lockfile');
    expect(ci.length).toBeGreaterThan(10);
    expect(ci.some((c) => Object.keys(c.env).length > 0)).toBe(true); // the env is really read
    expect(ci.map((c) => c.run)).toContain('pnpm exec turbo run test:coverage'); // the shard filter really dropped
    expect(scriptSteps(script)).toEqual(ci);
  });

  it('its e2e part runs the command every e2e shard runs, unsharded', () => {
    // A shard builds its package's dependencies first and then runs the suite `--only` (#976, the turbo cache). Unsharded that
    // is one `turbo run test:e2e`, which builds them itself (`test:e2e` depends on `^build`, held by ci-shards.test.ts).
    const runs = workflowRuns(yaml, 'e2e-suite').map((c) => c.run);
    expect(runs.filter((run) => run.includes('turbo run'))).toEqual([
      'pnpm exec turbo run build --filter=${{ matrix.package }}^...',
      'pnpm exec turbo run test:e2e --only --filter=${{ matrix.package }} -- ${{ matrix.args }}',
    ]);
    expect(scriptE2e(script)).toBe(
      (runs.find((run) => run.includes('test:e2e')) as string).replace(
        ' --only --filter=${{ matrix.package }} -- ${{ matrix.args }}',
        '',
      ),
    );
  });

  it('drops an inherited `E2E_SHARD`, which would narrow its e2e run to one shard and still pass', () => {
    const run = script.indexOf('pnpm exec turbo run test:e2e');
    expect(script.slice(0, run)).toMatch(/^unset E2E_SHARD$/m);
  });

  it('its e2e part installs the browsers CI installs: the union of the shards, which is also the installer default', () => {
    const ci = shardBrowsers(yaml);
    const fallback = read('scripts/ci-install-playwright.sh')
      .split('\n')
      .find((line) => line.startsWith('INSTALL_CMD='));
    const local = script
      .split('\n')
      .find((line) => /^\s*step "[^"]*" .*playwright install/.test(line));
    expect(ci).toEqual(['chromium', 'firefox', 'webkit']);
    expect(playwrightBrowsers(fallback as string)).toEqual(ci);
    expect(playwrightBrowsers(local as string)).toEqual(ci);
  });

  it('reads a job up to the next one, single-line runs only, each with its own env; a script up to its e2e part', () => {
    const yaml = [
      'jobs:',
      '  check:',
      '    steps:',
      '      - name: A',
      '        run: pnpm a',
      '        env:',
      '          # a comment',
      "          FOO: '1'",
      '          BAR: two',
      '      - name: B',
      '        run: |',
      '          multi',
      '      - uses: x/y@v1',
      '      - run: pnpm d',
      '        with:',
      '          retries: 3', // a `with:` input, not the env of the step before
      '        env:',
      "          ONLY_D: 'x'",
      '        timeout-minutes: 3',
      '  e2e:',
      '    steps:',
      '      - name: C',
      '        run: pnpm c',
    ].join('\n');
    expect(workflowRuns(yaml, 'check')).toEqual([
      { run: 'pnpm a', env: { FOO: '1', BAR: 'two' } },
      { run: '|', env: {} },
      { run: 'pnpm d', env: { ONLY_D: 'x' } },
    ]);
    expect(workflowRuns(yaml, 'e2e')).toEqual([{ run: 'pnpm c', env: {} }]);
    expect(() => workflowRuns(yaml, 'nope')).toThrow('no job nope');
    expect(() => workflowRuns('  check:\n    env:\n      A: 1', 'check')).toThrow(
      'job check sets a job-level env',
    );
    const script = [
      'step "A" pnpm a',
      `  step "B" bash -c 'pnpm b && pnpm c'`,
      'step "C" pnpm exec turbo run x $FORCE',
      'step "D" env FOO=1 BAR=two pnpm exec turbo run y $FORCE',
      'not a step',
      'if [ "$RUN_E2E" -eq 1 ]; then',
      '  step "E2E" pnpm e2e',
    ].join('\n');
    expect(scriptSteps(script)).toEqual([
      { run: 'pnpm a', env: {} },
      { run: 'pnpm b && pnpm c', env: {} },
      { run: 'pnpm exec turbo run x', env: {} },
      { run: 'pnpm exec turbo run y', env: { FOO: '1', BAR: 'two' } },
    ]);
  });

  it('reads an action step, the shards\u2019 browsers and the script\u2019s e2e command', () => {
    const action = [
      'runs:',
      '  steps:',
      '    - name: Setup',
      '      uses: x/y@v1',
      '    - name: Install dependencies',
      '      shell: bash',
      '      run: pnpm install --frozen-lockfile',
      '    - name: Other',
      '      run: echo other',
    ].join('\n');
    expect(actionRun(action, 'Install dependencies')).toBe('pnpm install --frozen-lockfile');
    expect(() => actionRun(action, 'Nope')).toThrow('no step Nope');
    expect(() => actionRun(action, 'Setup')).toThrow('step Setup has no single-line run');
    const shards = [
      '  e2e-suite:',
      '    strategy:',
      '      matrix:',
      '        include:',
      '          - shard: a',
      "            browsers: ''",
      '          - shard: b',
      '            browsers: webkit chromium # a comment',
      '          - shard: c',
      '            browsers: chromium firefox',
      '  e2e:',
      '            browsers: opera',
    ].join('\n');
    expect(shardBrowsers(shards)).toEqual(['chromium', 'firefox', 'webkit']);
    expect(() => shardBrowsers('  e2e-suite:\n    steps:')).toThrow(
      'no shard declares its browsers',
    );
    expect(() => shardBrowsers('  e2e:')).toThrow('no job e2e-suite');
    expect(scriptE2e('  step "E2E suites (x)" pnpm exec turbo run test:e2e $FORCE')).toBe(
      'pnpm exec turbo run test:e2e',
    );
    expect(() => scriptE2e('step "Other" pnpm x')).toThrow('no e2e step');
    expect(
      unsharded({ run: 'pnpm exec turbo run test:coverage ${{ matrix.filter }}', env: {} }),
    ).toEqual({ run: 'pnpm exec turbo run test:coverage', env: {} });
  });

  it('reads the browsers of a playwright install line', () => {
    expect(playwrightBrowsers('x playwright install --with-deps webkit chromium}')).toEqual([
      'chromium',
      'webkit',
    ]);
    expect(() => playwrightBrowsers('pnpm i')).toThrow('no playwright install');
  });
});
