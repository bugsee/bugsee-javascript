// #839 in REAL node and bun processes: the node:http interceptor is a process singleton, and a stop() + relaunch used to keep the FIRST
// launch's body policy (on -> off was a privacy fail-open: a body the application had turned capture off for was still recorded).
// Each case launches with one policy, stops, relaunches with another, makes one node:http POST (request body `e2e-request-body`, response
// body `e2e-response-body`) and asserts what the uploaded network.json carries: the SECOND launch's policy, in both directions and for the
// byte cap. Scenario: `runBodyPolicyRelaunchScenario` in `app/scenario.ts`.
import { strFromU8 } from '@bugsee/util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseBundles } from './bundle';
import { type MockCollector, startMockCollector } from './collector';
import { type RuntimeTarget, runScenarioProcess, runtimeTargets } from './runtimes';

const targets = runtimeTargets().filter(
  (t): t is RuntimeTarget & { bin: string } => t.bin !== undefined,
);

describe.each(targets)('node:http body policy across stop() + relaunch - $name', (target) => {
  let collector: MockCollector;
  beforeEach(async () => {
    collector = await startMockCollector();
  });
  afterEach(async () => {
    await collector.close();
  });

  const run = async (env: Record<string, string>): Promise<string> => {
    const result = await runScenarioProcess(
      target,
      collector.url,
      'body-policy-relaunch',
      env,
      40_000,
    );
    expect(result.timedOut, `process never exited:\n${result.stderr}`).toBe(false);
    expect(result.exitCode, result.stderr).toBe(0);
    const bundle = parseBundles(collector).find(
      (b) => (b.request as { summary?: string }).summary === 'e2e body policy relaunch',
    );
    expect(bundle, 'no error bundle was delivered').toBeDefined();
    const net = bundle?.files['network.json'];
    expect(net, 'no network.json in the bundle').toBeDefined();
    const text = strFromU8(net as Uint8Array);
    expect(text, 'the POST itself must be captured').toContain('/e2e-body-policy');
    return text;
  };

  it('on -> off: the relaunch that turns bodies off records neither body', async () => {
    const text = await run({ BUGSEE_E2E_BODIES_FIRST: 'on', BUGSEE_E2E_BODIES_SECOND: 'off' });
    expect(text).not.toContain('e2e-request-body');
    expect(text).not.toContain('e2e-response-body');
    // not merely a blanked body: the interceptor must not READ the bodies at all (no body-override entry exists)
    expect(text).not.toContain('"override":true');
  });

  it('off -> on: the relaunch that turns bodies on records both', async () => {
    const text = await run({ BUGSEE_E2E_BODIES_FIRST: 'off', BUGSEE_E2E_BODIES_SECOND: 'on' });
    expect(text).toContain('e2e-request-body');
    expect(text).toContain('e2e-response-body');
  });

  it('a smaller byte cap on the relaunch is honored', async () => {
    const text = await run({ BUGSEE_E2E_LIMIT_FIRST: '100000', BUGSEE_E2E_LIMIT_SECOND: '4' });
    expect(text).not.toContain('e2e-request-body');
    expect(text).toContain('size_too_large');
    // the interceptor itself dropped it at the new cap: the network provider's own re-check would leave a `"body":null` behind
    expect(text).not.toContain('"body":null');
  });

  it('a larger byte cap on the relaunch is honored', async () => {
    const text = await run({ BUGSEE_E2E_LIMIT_FIRST: '4', BUGSEE_E2E_LIMIT_SECOND: '100000' });
    expect(text).toContain('e2e-request-body');
  });
});
