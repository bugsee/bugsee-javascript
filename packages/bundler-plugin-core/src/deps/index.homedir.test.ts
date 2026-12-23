// os.homedir() throws when HOME is unset and the uid has no passwd entry (an arbitrary uid in a container): the
// dependency list must still be collected, with the catalog value that needs the environment dropped (#432).
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => {
    throw new Error('ENOENT: no home');
  },
}));

import { collectBuildDependencies } from './index';

const ROOT = join(__dirname, '../../test/fixtures/lockfiles');

it('a throwing homedir() leaves the environment unknown instead of losing the whole list', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bugsee-yarn-nohome-'));
  try {
    cpSync(join(ROOT, 'yarn4-catalog'), dir, { recursive: true });
    writeFileSync(
      join(dir, '.yarnrc.yml'),
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a Yarn rc interpolation, not a template
      'nodeLinker: node-modules\ncatalog:\n  debug: ${BUGSEE_TEST_DEBUG}\ncatalogs:\n  r:\n    react: 18.2.0\n',
    );
    vi.stubEnv('BUGSEE_TEST_DEBUG', '4.3.4');
    const result = await collectBuildDependencies({
      from: join(dir, 'apps/a'),
      scope: 'runtime',
      maxCount: 5000,
      env: {},
    });
    expect(result.collected).toBe(true);
    if (result.collected) {
      expect(result.payload.sidecar.dependencies.length).toBeGreaterThan(0);
      // the value needing the environment was dropped, not taken from process.env
      expect(
        result.payload.sidecar.dependencies.find((e) => e.name === 'debug' && e.direct)?.version,
      ).not.toBe('4.3.4');
    }
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});
