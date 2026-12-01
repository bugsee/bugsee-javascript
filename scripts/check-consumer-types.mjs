// Strict-consumer type check (issue #261). Packages whose public structural types must accept the REAL
// framework objects under `exactOptionalPropertyTypes` (which the repo's base tsconfig does not enable —
// a migration of its own) carry a `tsconfig.exact.json` covering one file, `src/consumer-types.test-d.ts`.
// This runs each one and fails ONLY on diagnostics located in that file: the flag also flags unrelated
// workspace source it imports, and those are not what this gate asserts.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('../packages/', import.meta.url).pathname;
const CONSUMER = 'src/consumer-types.test-d.ts';
let failed = 0;
let checked = 0;
for (const name of readdirSync(root)) {
  const dir = join(root, name);
  if (!existsSync(join(dir, 'tsconfig.exact.json'))) continue;
  checked += 1;
  const run = spawnSync('pnpm', ['exec', 'tsc', '-p', 'tsconfig.exact.json'], {
    cwd: dir,
    encoding: 'utf8',
  });
  if (run.error) throw run.error;
  const ours = `${run.stdout}${run.stderr}`.split('\n').filter((l) => l.startsWith(CONSUMER));
  if (ours.length > 0) {
    failed += 1;
    console.error(
      `@bugsee/${name}: consumer types rejected under exactOptionalPropertyTypes\n${ours.join('\n')}`,
    );
  } else if (run.status === null) {
    failed += 1;
    console.error(`@bugsee/${name}: tsc did not run to completion`);
  }
}
if (checked === 0) {
  console.error('no tsconfig.exact.json found: the consumer-types gate would check nothing');
  process.exit(1);
}
console.log(`consumer types: ${checked} package(s) checked, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
