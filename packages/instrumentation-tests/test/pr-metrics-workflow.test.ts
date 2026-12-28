import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// .github/workflows/pr-metrics.yml is a `workflow_run` workflow: it runs with a token that can write to pull requests even for a
// FORK's pull request, so it is safe only while it keeps a handful of properties. They are easy to lose in an innocent edit and
// invisible in review, so each is pinned here. The second block pins the contract between the CI jobs that upload the metrics and
// the workflow that reads them: a renamed artifact would silently turn the comment into "not available".
const root = fileURLToPath(new URL('../../../', import.meta.url));
const load = (file: string) => parse(readFileSync(join(root, '.github/workflows', file), 'utf8'));

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  with?: Record<string, unknown>;
  'continue-on-error'?: unknown;
  env?: Record<string, string>;
}
const stepsOf = (job: { steps: Step[] }): Step[] => job.steps;

describe('pr-metrics.yml (privileged workflow_run: safe by construction)', () => {
  const workflow = load('pr-metrics.yml');
  const job = workflow.jobs.comment;
  const raw = readFileSync(join(root, '.github/workflows/pr-metrics.yml'), 'utf8');

  it('is triggered only by the completion of the CI workflow, never by pull_request_target or pull_request', () => {
    expect(Object.keys(workflow.on)).toEqual(['workflow_run']);
    expect(workflow.on.workflow_run).toEqual({ workflows: ['CI'], types: ['completed'] });
    expect(raw).not.toContain('pull_request_target');
  });

  it('has least privilege: no permissions by default, and only artifact-read + PR-write on the one job', () => {
    expect(workflow.permissions).toEqual({});
    expect(Object.keys(workflow.jobs)).toEqual(['comment']);
    expect(job.permissions).toEqual({ actions: 'read', 'pull-requests': 'write' });
  });

  it('only reports for pull request runs that were not cancelled', () => {
    expect(job.if).toContain("github.event.workflow_run.event == 'pull_request'");
    expect(job.if).toContain("github.event.workflow_run.conclusion != 'cancelled'");
  });

  it('checks out the default branch only (no ref), without persisting credentials', () => {
    const checkouts = stepsOf(job).filter((step) => step.uses?.startsWith('actions/checkout'));
    expect(checkouts).toHaveLength(1);
    expect(checkouts[0]!.with).toEqual({
      'persist-credentials': false,
      'sparse-checkout': 'scripts/pr-metrics',
    });
    expect(raw).not.toMatch(/^\s*ref:/m);
    expect(raw).not.toContain('head_ref');
  });

  it('never interpolates an expression into a shell command: every ${{ }} reaches a script through env', () => {
    for (const step of stepsOf(job)) {
      if (step.run !== undefined) expect(step.run, step.name).not.toContain('${{');
    }
    expect(Object.keys(job.env).sort()).toEqual([
      'GH_TOKEN',
      'HEAD_SHA',
      'PR_FROM_EVENT',
      'REPO',
      'RUN_ID',
      'RUN_URL',
    ]);
  });

  it('does not run anything from the downloaded artifacts or the pull request: its only program is the trusted metrics CLI', () => {
    const programs = stepsOf(job)
      .flatMap((step) => (step.run ?? '').split('\n'))
      .filter((line) => !line.trim().startsWith('#'))
      .filter((line) => /\bnode\b|\bpnpm\b|\bnpm\b|\bbash\b|\bsh\b/.test(line));
    expect(programs.length).toBeGreaterThan(0);
    for (const line of programs) expect(line).toMatch(/node scripts\/pr-metrics\/cli\.mjs/);
    expect(raw).not.toMatch(/pnpm install|npm (ci|install)/);
  });

  it("re-checks that the pull request still has the run's commit as its head before commenting (no stale overwrite)", () => {
    const find = stepsOf(job).find((step) => step.name === 'Find the pull request')!;
    expect(find.run).toContain('.head.sha');
    expect(find.run).toContain('"$HEAD_SHA"');
  });

  it('updates one comment in place, found by the same marker the renderer writes', () => {
    const marker = readFileSync(join(root, 'scripts/pr-metrics/lib.mjs'), 'utf8').match(
      /MARKER = '([^']+)'/,
    )![1]!;
    expect(raw).toContain(`startswith("${marker}")`);
    expect(raw).toContain('--method PATCH');
    expect(raw).toContain('--method POST');
  });
});

describe('CI ↔ pr-metrics artifact contract', () => {
  const ci = load('ci.yml');
  const reader = readFileSync(join(root, '.github/workflows/pr-metrics.yml'), 'utf8');
  const uploads = (job: { steps: Step[] }) =>
    stepsOf(job).filter((step) => step.uses?.startsWith('actions/upload-artifact'));

  it('every coverage shard collects and uploads its own metrics-coverage-<shard> artifact, even when a threshold failed', () => {
    const steps = stepsOf(ci.jobs.coverage);
    const collect = steps.find((step) => step.run?.includes('cli.mjs collect coverage'))!;
    expect(collect.run).toContain('--out metrics/coverage.json');
    expect(collect.if).toBe('${{ !cancelled() }}');
    const [upload] = uploads(ci.jobs.coverage);
    expect(uploads(ci.jobs.coverage)).toHaveLength(1);
    expect(upload!.with).toMatchObject({
      name: 'metrics-coverage-${{ matrix.shard }}',
      path: 'metrics/coverage.json',
    });
    expect(upload!.if).toBe('${{ !cancelled() }}');
    // informational: neither step can fail the shard, a re-run of it can overwrite its artifact, a missing file is not an error
    for (const step of [collect, upload!]) expect(step['continue-on-error']).toBe(true);
    expect(upload!.with).toMatchObject({ overwrite: true, 'if-no-files-found': 'ignore' });
    expect(steps.indexOf(collect)).toBeGreaterThan(
      steps.findIndex((step) => step.run?.includes('test:coverage')),
    );
  });

  it('the build job uploads metrics-size as its LAST steps (every dist exists; a collector problem hides no check) and cannot fail it', () => {
    const steps = stepsOf(ci.jobs.typecheck);
    const collect = steps.findIndex((step) => step.run?.includes('cli.mjs collect size'));
    expect(steps[collect]!.run).toContain('--out metrics/size.json');
    expect(collect).toBeGreaterThan(
      steps.findIndex((step) => step.run === 'pnpm exec turbo run build'),
    );
    for (const check of [
      'pnpm check:consumer-types',
      'pnpm check:dist-inlining && pnpm --filter @bugsee/instrumentation-tests test:dist',
    ])
      expect(collect).toBeGreaterThan(steps.findIndex((step) => step.run === check));
    expect(collect).toBe(steps.length - 2);
    const [upload] = uploads(ci.jobs.typecheck);
    expect(upload).toBe(steps.at(-1));
    expect(upload!.with).toMatchObject({
      name: 'metrics-size',
      path: 'metrics/size.json',
      overwrite: true,
      'if-no-files-found': 'ignore',
    });
    expect(steps[collect]!['continue-on-error']).toBe(true);
    expect(upload!['continue-on-error']).toBe(true);
  });

  it('never comments on an incomplete head: a failed or empty download leaves the existing comment untouched', () => {
    const job = parse(reader).jobs.comment as { steps: Step[] };
    const download = stepsOf(job).find((step) => step.name === "Download this run's metrics")!;
    expect(download.run).not.toContain('|| true');
    for (const name of ['Render the comment', 'Create or update the comment'])
      expect(stepsOf(job).find((step) => step.name === name)!.if).toBe(
        "steps.head.outputs.ok == 'true'",
      );
  });

  it('the reader downloads exactly the artifacts the jobs upload (the metrics-* family), for the PR run and the main baseline', () => {
    expect(reader.match(/--pattern 'metrics-\*'/g)).toHaveLength(2);
    expect(reader).toContain('--workflow ci.yml --branch main --event push --status success');
    expect(ci.name).toBe(parse(reader).on.workflow_run.workflows[0]);
  });

  it("the uploads never become a gate: they are not part of an aggregator's `needs` and add no job", () => {
    expect(Object.keys(ci.jobs).sort()).toEqual(
      [
        'build',
        'check',
        'coverage',
        'e2e',
        'e2e-suite',
        'harness-unit',
        'lint',
        'tsc',
        'typecheck',
        'unit-node24',
      ].sort(),
    );
  });
});
