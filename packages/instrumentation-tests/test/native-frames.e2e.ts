// Errors raised inside the runtime's own builtins, in a REAL process (node and bun): the runtime's frames are never the user's, so the
// first user frame (the grouping location) is the application's. Bun prints its builtins as `forEach (native:1:11)`, its host functions
// as `parse (unknown)` and its JSON parser as `<parse> (:0)`; every one of those was the user's (and so the location) before.
// Scenario `native-frames` in `app/scenario.ts`.
import { type ParsedBundle, parseBundles, readJson } from '@bugsee/e2e-kit';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type MockCollector, startMockCollector } from './collector';
import { type RuntimeTarget, runScenarioProcess, runtimeTargets } from './runtimes';

const targets = runtimeTargets().filter(
  (t): t is RuntimeTarget & { bin: string } => t.bin !== undefined,
);

interface Frame {
  trace: string;
  user?: boolean;
  data?: { member?: string; source?: string };
}
interface Crash {
  exception: { reason?: string; frames: Frame[] };
}

const framesOf = (bundle: ParsedBundle): Frame[] =>
  readJson<Crash>(bundle, 'crash.json').exception.frames;
/** A frame of the runtime's own: V8's builtins (`<anonymous>` with no line, `node:`), Bun's `native:`, `unknown`, `:0`. */
const RUNTIME_FRAME = /\((?:native:\d+:\d+|unknown|:0|<anonymous>|node:[^)]*)\)$/;
const IN_THE_APP = /app[/\\]scenario\.ts:\d+:\d+\)?$/;

describe.each(targets)("the runtime's own frames are never the user's - $name", (target) => {
  let collector: MockCollector;
  let bundles: ParsedBundle[];
  beforeEach(async () => {
    collector = await startMockCollector();
    const result = await runScenarioProcess(target, collector.url, 'native-frames', {}, 60_000);
    expect(result.timedOut, `process never exited:\n${result.stderr}`).toBe(false);
    expect(result.exitCode, result.stderr).toBe(0);
    bundles = parseBundles(collector);
  }, 90_000);
  afterEach(async () => {
    await collector.close();
  });

  const reportFor = (reason: RegExp): Frame[] => {
    const bundle = bundles.find((b) =>
      reason.test(readJson<Crash>(b, 'crash.json').exception.reason ?? ''),
    );
    expect(
      bundle,
      bundles.map((b) => readJson<Crash>(b, 'crash.json').exception.reason).join('\n'),
    ).toBeDefined();
    return framesOf(bundle as ParsedBundle);
  };

  it("a builtin refusing its argument (new Promise(5)): the runtime frame on top is not the user's; the caller is", () => {
    const frames = reportFor(/Promise/);
    const shown = JSON.stringify(frames, null, 1);
    // Never vacuous: the runtime's frame IS on top.
    expect(RUNTIME_FRAME.test(frames[0]?.trace ?? ''), shown).toBe(true);
    expect(
      frames.filter((f) => RUNTIME_FRAME.test(f.trace)).every((f) => f.user === false),
      shown,
    ).toBe(true);
    const first = frames.find((f) => f.user === true);
    expect(first?.data?.member, shown).toBe('appConstructsAPromise');
    expect(first?.trace, shown).toMatch(IN_THE_APP);
  });

  it("a host function throwing inside a builtin's callback (JSON.parse in map): the first user frame is the application's", () => {
    const frames = reportFor(/JSON/);
    const shown = JSON.stringify(frames, null, 1);
    expect(RUNTIME_FRAME.test(frames[0]?.trace ?? ''), shown).toBe(true);
    expect(
      frames.filter((f) => RUNTIME_FRAME.test(f.trace)).every((f) => f.user === false),
      shown,
    ).toBe(true);
    // Bun omits some application frames of this stack itself (measured: neither the callback nor appParsesInAMap is shown), so the
    // assertion is the guarantee: the first user frame is in the application's own file, never the runtime's.
    expect(frames.find((f) => f.user === true)?.trace, shown).toMatch(IN_THE_APP);
  });

  const SDK_HOOK = /rejection-origin\.[cm]?[jt]s/;
  const reportWithMember = (member: string): Frame[] => {
    const bundle = bundles.find((b) => framesOf(b).some((f) => f.data?.member?.includes(member)));
    expect(
      bundle,
      bundles.map((b) => JSON.stringify(framesOf(b).map((f) => f.trace))).join('\n'),
    ).toBeDefined();
    return framesOf(bundle as ParsedBundle);
  };

  // Bun omits both the hook's frame and the application function under these builtins (measured: `all (unknown)` then the scenario
  // runner), so there the report is found by the builtin on top and the guarantee is that the first user frame is the application's.
  const reportForBun = (member: string): Frame[] => {
    const builtin = member === 'appCallsPromiseAll' ? 'all' : 'race';
    const bundle = bundles.find((b) => framesOf(b)[0]?.trace.startsWith(`at ${builtin} `));
    expect(
      bundle,
      bundles.map((b) => JSON.stringify(framesOf(b).map((f) => f.trace))).join('\n'),
    ).toBeDefined();
    return framesOf(bundle as ParsedBundle);
  };

  it.each([
    'appCallsPromiseAll',
    'appCallsPromiseRace',
  ])("a static the SDK's Promise hook forwards refusing its argument (%s): the hook's frame is not the user's; the caller is", (member) => {
    const frames = target.name === 'node' ? reportWithMember(member) : reportForBun(member);
    const shown = JSON.stringify(frames, null, 1);
    expect(
      frames.filter((f) => SDK_HOOK.test(f.trace)).every((f) => f.user === false),
      shown,
    ).toBe(true);
    const first = frames.find((f) => f.user === true);
    expect(first?.trace, shown).toMatch(IN_THE_APP);
    if (target.name === 'node') {
      // Never vacuous on V8: the hook IS on the stack, right under the builtin, and the caller is the first user frame.
      expect(
        frames.some((f) => SDK_HOOK.test(f.trace)),
        shown,
      ).toBe(true);
      expect(first?.data?.member, shown).toBe(member);
    }
  });

  it("http.request('not a url'): the SDK's node:http wrapper is not the user's frame; the caller is", () => {
    const INTERCEPTOR = /http-interceptor\.[cm]?[jt]s/;
    const frames = reportWithMember('appRequestsAnInvalidUrl');
    const shown = JSON.stringify(frames, null, 1);
    expect(
      frames.some((f) => INTERCEPTOR.test(f.trace)),
      shown,
    ).toBe(true); // never vacuous: the wrapper IS on the stack
    expect(
      frames.filter((f) => INTERCEPTOR.test(f.trace)).every((f) => f.user === false),
      shown,
    ).toBe(true);
    const first = frames.find((f) => f.user === true);
    expect(first?.data?.member, shown).toBe('appRequestsAnInvalidUrl');
    expect(first?.trace, shown).toMatch(IN_THE_APP);
  });

  it("p.catch(Promise.reject): the engine calls the hook's reject unbound; its frame is never the user's", () => {
    // The only report whose top frame is the native `reject` (the engine called the hook's wrapper; no application frame calls it).
    const bundle = bundles.find((b) => /^at reject \(/.test(framesOf(b)[0]?.trace ?? ''));
    expect(
      bundle,
      bundles.map((b) => JSON.stringify(framesOf(b).map((f) => f.trace))).join('\n'),
    ).toBeDefined();
    const frames = framesOf(bundle as ParsedBundle);
    const shown = JSON.stringify(frames, null, 1);
    expect(
      frames.some((f) => SDK_HOOK.test(f.trace)),
      shown,
    ).toBe(true); // never vacuous: the hook's reject IS on the stack
    expect(
      frames.filter((f) => SDK_HOOK.test(f.trace)).every((f) => f.user === false),
      shown,
    ).toBe(true);
  });
});
