// The exit code a fatal event ends a real process with, and what the host's own handler is given, must be the same with the SDK
// installed as without it (bugsee-javascript#1005).
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';
import { runtimeTargets } from './runtimes';

const entry = fileURLToPath(new URL('../app/exit-parity-scenario.ts', import.meta.url));
const flag = (mode: string): string => `--unhandled-rejections=${mode}`;

const CASES: ReadonlyArray<
  readonly [scenario: string, flags: readonly string[], env?: Record<string, string>]
> = [
  ['reject', []], // nothing else keeps the loop running: Bun handles it after the loop has drained
  ['reject+alive', []],
  ['reject+own', []],
  ['reject+code3', []],
  ['throw', []],
  ['throw+alive', []],
  ['throw+own', []],
  ['throw+code3', []],
  ['reject', [flag('warn')]],
  ['reject+code3', [flag('warn')]],
  ['reject', [flag('none')]],
  ['reject', [flag('strict')]],
  ['reject+code3', [flag('strict')]],
  ['reject+own', [flag('strict')]], // reaches the uncaughtException path
  ['reject', [flag('warn-with-error-code')]],
  ['reject+code3', [flag('warn-with-error-code')]],
  ['reject+caught', []],
  ['reject+caught+alive', []],
  ['reject+caught', [flag('throw')]],
  ['reject+caught', [flag('strict')]],
  ['reject+capture', []],
  ['reject+capture', [flag('throw')]],
  ['reject+rethrow', []],
  ['reject+rethrow', [flag('throw')]],
  ['reject+rethrow+onexit', []],
  ['reject+rethrow+onexit', [flag('throw')]],
  ['reject+once', []],
  ['reject+once', [flag('strict')]],
  ['reject+see', []],
  ['reject+see+string', []],
  ['reject+see', [flag('throw')]],
  ['reject+see+string', [flag('throw')]],
  ['reject+see+string', [flag('strict')]],
  ['reject+reads+null', []],
  ['reject+reads+null', [flag('throw')]],
  ['reject+domain', []],
  ['reject+domain+alive', []],
  ['throw+domain', []],
  ['reject+exit0+alive', []],
  ['throw+exit0+alive', []],
  ['reject', ['--unhandled-rejections', 'warn']],
  // The command line beats NODE_OPTIONS.
  ['reject+alive', [flag('warn')], { NODE_OPTIONS: flag('strict') }],
  // In a worker thread, what the parent is given counts too (bugsee-javascript#1014).
  ['worker+throw', []],
  ['worker+throw+listens', []],
  ['worker+throw+string+listens', []],
  ['worker+reject', []],
  ['worker+reject+alive', []],
  ['worker+reject+alive+listens', []],
  ['worker+reject+string+alive+listens', []],
  ['worker+reject+null+alive+listens', []],
  ['worker+reject+alive+listens', [flag('strict')]],
  ['worker+reject+alive+listens', [flag('warn')]],
  ['worker+throw+own+listens', []],
  ['worker+reject+own+alive+listens', []],
  ['worker+throw+caught+alive+listens', []],
  ['worker+reject+caught+alive+listens', []],
  ['worker+reject+see+string+alive+listens', []],
  ['worker+throw+domain+listens', []],
  ['worker+throw+rethrow+listens', []],
  ['worker+reject+rethrow+alive+listens', []],
  ['worker+reject+rethrow+onexit+alive+listens', []],
  ['worker+reject+capture+alive+listens', []],
  ['worker+reject+string+alive+listens', [flag('throw')]],
  // Node reads the flag from NODE_OPTIONS, Bun does not.
  ['reject+alive', [], { NODE_OPTIONS: flag('warn') }],
];

// Plain Bun 1.5.0 ends this worker either before it dispatches the rejection (exit 0) or after it (exit 1), by chance and more
// often 1 under load, so one run without the SDK is no reference for another with it. `worker+reject+alive` holds the loop and
// pins the SDK's own behaviour there.
const BUN_EITHER = 'worker+reject';
const BUN_OWN_OUTCOMES = [0, 1].map((code) => ({ code, seen: [] as string[] }));

/** The exit code, and what a `see` listener printed. */
async function outcome(
  bin: string,
  args: readonly string[],
  env: Record<string, string> = {},
): Promise<{ code: number; seen: string[] }> {
  const dataDir = await mkdtemp(join(tmpdir(), 'bugsee-exit-'));
  try {
    return await new Promise((resolve, reject) => {
      const options = { timeout: 20_000, env: { ...process.env, ...env } };
      execFile(bin, [...args, dataDir], options, (error, stdout, stderr) => {
        const code = error === null ? 0 : error.code;
        // A child that was killed, never started, or died before the event would "match" another that did the same.
        if (typeof code !== 'number' || !stdout.includes('armed')) {
          reject(new Error(`the scenario did not run: ${String(error)}\n${stderr}`));
        } else {
          resolve({ code, seen: stdout.split('\n').filter((line) => line.startsWith('seen ')) });
        }
      });
    });
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

for (const target of runtimeTargets()) {
  describe.skipIf(target.bin === undefined)(`exit code parity: ${target.name}`, () => {
    for (const [scenario, flags, env] of CASES) {
      const name = [scenario, ...flags, ...(env === undefined ? [] : [JSON.stringify(env)])];
      it.concurrent(name.join(' '), { timeout: 60_000 }, async ({ expect }) => {
        const run = (sdk: string) =>
          outcome(target.bin as string, [...flags, entry, sdk, scenario], env);
        if (target.name === 'bun' && name.join(' ') === BUN_EITHER) {
          expect(BUN_OWN_OUTCOMES).toContainEqual(await run(target.name));
          return;
        }
        const without = await run('none');
        expect(await run(target.name)).toEqual(without);
      });
    }
  });
}
