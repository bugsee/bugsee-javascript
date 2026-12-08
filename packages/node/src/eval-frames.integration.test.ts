import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createClient, setStackAppRoot } from '@bugsee/core';
import { strFromU8, unzipSync } from '@bugsee/util';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

// Round 15: a frame in code run by `eval` / `new Function` names its ORIGIN, `eval at fn (<location>), <anonymous>:l:c`. That
// location was left absolute in the crash frame's `trace`, its `data.source` and the description, so the report carried the install
// directory (a user name, a project name) and its grouping changed with it. REAL Node frames, through a real core client.

// The scenarios: an application module (ESM and CommonJS) that runs code through each mechanism and returns what it threw.
const ESM = `
import vm from 'node:vm';
export function viaEval() { try { eval('throw new Error("eval")'); } catch (e) { return e; } }
export function viaFunction() { try { new Function('throw new Error("fn") // INSTALL')(); } catch (e) { return e; } }
export function viaNested() { try { eval('eval(\\'throw new Error("nested")\\')'); } catch (e) { return e; } }
export function viaVm(file) {
  try { vm.runInContext('throw new Error("vm")', vm.createContext({ Error }), { filename: file }); } catch (e) { return e; }
}
`;
const CJS = `
exports.viaEval = function viaEval() { try { eval('throw new Error("cjs eval")'); } catch (e) { return e; } };
`;

type Scenario = 'viaEval' | 'viaFunction' | 'viaNested' | 'viaVm' | 'cjsEval';

const dirs: string[] = [];
/** One install of the application: its own directory, the modules in it. */
function install(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bugsee-eval-install-'))); // the real path: what the engine names (macOS /var is /private/var)
  dirs.push(dir);
  // V8 caches a compiled `new Function` body by its source, origin included: within ONE process the second install's function
  // would be the first's, naming the first directory. Each install's body differs by a trailing comment (positions unchanged); two
  // real installs are two processes.
  writeFileSync(join(dir, 'app.mjs'), ESM.replace('INSTALL', dir));
  writeFileSync(join(dir, 'app.cjs'), CJS);
  return dir;
}

async function thrownIn(dir: string, scenario: Scenario): Promise<Error> {
  if (scenario === 'cjsEval') {
    const mod = (await import(pathToFileURL(join(dir, 'app.cjs')).href)) as {
      default: { viaEval: () => Error };
    };
    return mod.default.viaEval();
  }
  const mod = (await import(pathToFileURL(join(dir, 'app.mjs')).href)) as Record<
    string,
    (file: string) => Error
  >;
  return (mod[scenario] as (file: string) => Error)(join(dir, 'script.vm.js'));
}

/** The report a real client builds for `error` with the application root at `dir`: crash.json and request.json. */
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
        runtime: { type: 'node', version: '' },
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

describe('frames of code run by eval, new Function and vm (real Node)', () => {
  const first = install();
  const second = install();

  it.each([
    'viaEval',
    'viaFunction',
    'viaNested',
    'viaVm',
    'cjsEval',
  ] as const)('%s: no install directory in the crash or the description', async (scenario) => {
    const error = await thrownIn(first, scenario);
    // the raw stack really names the install directory: the case is live, not vacuous
    expect(error.stack).toContain(first);
    const { crash, request } = await reportOf(first, error);
    expect(crash).not.toContain(first);
    expect(request).not.toContain(first);
    // the application's own module is named relative to its root
    expect(crash).toContain(scenario === 'cjsEval' ? './app.cjs' : './app.mjs');
  });

  it('an eval frame names its origin relative to the root: `eval at fn (./app.mjs:l:c), <anonymous>`', async () => {
    const { crash } = await reportOf(first, await thrownIn(first, 'viaEval'));
    expect(crash).toMatch(/eval at viaEval \(\.\/app\.mjs:\d+:\d+\), <anonymous>/);
  });

  it.each([
    'viaEval',
    'viaFunction',
    'viaNested',
    'viaVm',
    'cjsEval',
  ] as const)('%s: the same crash frames from two install directories', async (scenario) => {
    // The application's frames (the evaluated code and the module that ran it); the test harness's own frames below them are left out.
    const frames = async (dir: string): Promise<Array<{ trace: string }>> =>
      (
        JSON.parse((await reportOf(dir, await thrownIn(dir, scenario))).crash) as {
          exception: { frames: Array<{ trace: string }> };
        }
      ).exception.frames.filter(
        (frame) => !/eval-frames\.integration|node_modules|\(node:/.test(frame.trace),
      );
    const fromFirst = await frames(first);
    expect(fromFirst.length).toBeGreaterThanOrEqual(2);
    expect(await frames(second)).toEqual(fromFirst);
  });
});
