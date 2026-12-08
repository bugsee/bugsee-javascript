// Runs under the REAL Bun runtime (`bun test`, the package's `test:e2e`). Round 15: a frame of code run by `eval` / `new Function` /
// `vm` must not carry the install directory into the crash or the description, and the application's frames must not change with it.
// The Node twin is `packages/node/src/eval-frames.integration.test.ts`; Bun (JavaScriptCore) writes these frames its own way, so the
// same scenarios are run here through a real core client.
import { afterAll, afterEach, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createClient, setStackAppRoot } from '@bugsee/core';
import { strFromU8, unzipSync } from '@bugsee/util';

// Each install's `new Function` body differs by a trailing comment (positions unchanged): an engine may cache a compiled body by its
// source within one process; two real installs are two processes.
const ESM = `
import vm from 'node:vm';
export function viaEval() { try { eval('throw new Error("eval")'); } catch (e) { return e; } }
export function viaFunction() { try { new Function('throw new Error("fn") // INSTALL')(); } catch (e) { return e; } }
export function viaNested() { try { eval('eval(\\'throw new Error("nested")\\')'); } catch (e) { return e; } }
export function viaVm(file) {
  try { vm.runInContext('throw new Error("vm")', vm.createContext({ Error }), { filename: file }); } catch (e) { return e; }
}
`;

type Scenario = 'viaEval' | 'viaFunction' | 'viaNested' | 'viaVm';
const SCENARIOS: Scenario[] = ['viaEval', 'viaFunction', 'viaNested', 'viaVm'];

const dirs: string[] = [];
function install(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bugsee-bun-eval-install-'))); // the real path: what the engine names (macOS /var is /private/var)
  dirs.push(dir);
  writeFileSync(join(dir, 'app.mjs'), ESM.replace('INSTALL', dir));
  return dir;
}

async function thrownIn(dir: string, scenario: Scenario): Promise<Error> {
  const mod = (await import(pathToFileURL(join(dir, 'app.mjs')).href)) as Record<
    Scenario,
    (file: string) => Error
  >;
  return mod[scenario](join(dir, 'script.vm.js'));
}

async function reportOf(dir: string, error: Error): Promise<{ crash: string; request: string }> {
  setStackAppRoot(dir);
  const sent: Array<{ body: Uint8Array }> = [];
  const client = createClient({
    uploadPipeline: {
      enqueue: async (bundle: { body: Uint8Array }) => {
        sent.push(bundle);
        return { ok: true };
      },
      flush: async () => true,
      drop: () => {},
    } as never,
    appToken: 't',
    getEnvironment: () =>
      ({
        platform: { type: 'node', version: '1' },
        runtime: { type: 'bun', version: '' },
        sdk: { version: '0', type: 'javascript' },
      }) as never,
    scheduler: { setInterval: () => 'h', clearInterval: () => {} },
  });
  client.launch();
  await client.logException(error);
  expect(sent).toHaveLength(1);
  const files = unzipSync((sent[0] as { body: Uint8Array }).body);
  return {
    crash: strFromU8(files['crash.json'] as Uint8Array),
    request: strFromU8(files['request.json'] as Uint8Array),
  };
}

afterEach(() => {
  setStackAppRoot(undefined);
});
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const first = install();
const second = install();

for (const scenario of SCENARIOS) {
  test(`${scenario}: no install directory in the crash or the description`, async () => {
    const error = await thrownIn(first, scenario);
    expect(error.stack ?? '').toContain(first); // the case is live: the raw stack names the directory
    const { crash, request } = await reportOf(first, error);
    expect(crash).not.toContain(first);
    expect(request).not.toContain(first);
  });

  test(`${scenario}: the same application frames from two install directories`, async () => {
    const frames = async (dir: string): Promise<Array<{ trace: string }>> =>
      (
        JSON.parse((await reportOf(dir, await thrownIn(dir, scenario))).crash) as {
          exception: { frames: Array<{ trace: string }> };
        }
      ).exception.frames.filter(
        (frame) => !/bun-test|node_modules|\(node:|native/.test(frame.trace),
      );
    const fromFirst = await frames(first);
    expect(fromFirst.length).toBeGreaterThanOrEqual(1);
    expect(await frames(second)).toEqual(fromFirst);
  });
}
