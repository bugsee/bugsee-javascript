// Every test FILE gets its own os.tmpdir(). A launch without a `dataDir` keeps its data under os.tmpdir()/bugsee/<hash of the token>,
// and that shared root holds the dead instance subtrees of other runs (and of files running in parallel), which launch then RECOVERS:
// a test counting uploads got 3 for 1. Node's tmpdir() reads TMPDIR (TMP / TEMP on Windows) on every call.
//
// The variables are put back once the file is done: without isolation (`vitest --no-isolate`) the next file runs in this same process,
// and it would make its own folder inside this one, already deleted.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

const VARIABLES = ['TMPDIR', 'TMP', 'TEMP'] as const;
const saved = VARIABLES.map((name) => [name, process.env[name]] as const);
const privateTmp = mkdtempSync(join(tmpdir(), 'bugsee-tests-'));
for (const name of VARIABLES) process.env[name] = privateTmp;

afterAll(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  // A bounded stop() can leave a persist running on the threadpool, still writing into this tree: retry (ENOTEMPTY / EBUSY) as
  // launch-lifecycle.test.ts's rmTree does.
  rmSync(privateTmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
});
