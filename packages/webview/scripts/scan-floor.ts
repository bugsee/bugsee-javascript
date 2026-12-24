/// <reference types="node" />
// Scan the shipped scripts for what the engine floor cannot take (build/scan-floor.ts). Part of `pnpm build`: a finding fails the
// build, so a script that the floor engines cannot parse never leaves `dist`.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ENGINE_FLOOR } from '../build/engine-floor';
import { SHIPPED_SCRIPTS } from '../build/release-info';
import { scanFloor } from '../build/scan-floor';

const dist = join(import.meta.dirname, '..', 'dist');
let failed = false;
for (const file of Object.values(SHIPPED_SCRIPTS)) {
  const findings = scanFloor(readFileSync(join(dist, file), 'utf8'));
  for (const f of findings) {
    failed = true;
    console.error(`${file}:${f.line}: ${f.kind}: ${f.detail}`);
  }
}
if (failed) {
  console.error(
    `\nThe shipped script holds syntax or builtins beyond the engine floor (Chromium ${ENGINE_FLOOR.chromium}, WebKit ${ENGINE_FLOOR.webkit}).`,
  );
  process.exit(1);
}
console.log(
  `@bugsee/webview: shipped scripts are inside the engine floor (Chromium ${ENGINE_FLOOR.chromium}, WebKit ${ENGINE_FLOOR.webkit})`,
);
