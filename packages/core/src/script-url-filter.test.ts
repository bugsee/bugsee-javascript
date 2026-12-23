import { describe, expect, it, vi } from 'vitest';
import type { CrashFrame, CrashJson } from './crash';
import { createReportingRequest, type ReportingRequest } from './reporting';
import {
  allScriptFramesMatch,
  createScriptUrlIgnorer,
  exemptFromUrlFilters,
  isDetectedScriptReport,
  isExtensionOnlyReport,
  isUrlExempt,
  isUrlFiltered,
  markUrlFiltered,
} from './script-url-filter';

const frame = (source: string | undefined, line: number | null = 1): CrashFrame => ({
  trace: `at f (${source})`,
  user: true,
  ...(source === undefined ? {} : { data: { source, ...(line === null ? {} : { line }) } }),
});

const request = (
  sources: ReadonlyArray<string | undefined | CrashFrame>,
  mechanism: 'uncaught' | 'unhandledrejection' | 'programmatic' | 'http-error' = 'uncaught',
  type: 'crash' | 'error' = 'crash',
): ReportingRequest => {
  const crash: CrashJson = {
    exception_type: 'error',
    ndkCrash: false,
    handled: false,
    exception: {
      name: 'Error',
      frames: sources.map((s) => (typeof s === 'object' ? s : frame(s))),
    },
  };
  return createReportingRequest({ source: { type, mechanism }, crash });
};

const EXT = 'chrome-extension://abc/executors/200.js';
const APP = 'https://app.example/main.js';

describe('isDetectedScriptReport', () => {
  it.each([
    ['uncaught crash', 'uncaught', 'crash', true],
    ['unhandledrejection error', 'unhandledrejection', 'error', true],
    ['programmatic (the application own logException)', 'programmatic', 'error', false],
    ['http-error (no script stack)', 'http-error', 'error', false],
  ] as const)('%s -> %s', (_l, mechanism, type, expected) => {
    expect(isDetectedScriptReport(request([EXT], mechanism, type))).toBe(expected);
  });

  it('a bug report is never one', () => {
    const bug = createReportingRequest({ source: { type: 'code_upload', mechanism: 'uncaught' } });
    expect(isDetectedScriptReport(bug)).toBe(false);
  });
});

describe('allScriptFramesMatch / isExtensionOnlyReport', () => {
  it('is true when every script frame is an extension', () => {
    expect(isExtensionOnlyReport(request([EXT, 'moz-extension://u/a.js']))).toBe(true);
  });

  it('is false when the application is anywhere in the stack (an error passing through an extension frame)', () => {
    expect(isExtensionOnlyReport(request([EXT, APP]))).toBe(false);
    expect(isExtensionOnlyReport(request([APP, EXT]))).toBe(false);
  });

  it('skips engine-native frames and frames with no file, but never judges an empty set', () => {
    expect(isExtensionOnlyReport(request([EXT, '[native code]', undefined]))).toBe(true);
    expect(isExtensionOnlyReport(request([EXT, frame('<anonymous>', null)]))).toBe(true);
    // `<anonymous>` WITH a line is the application's eval code
    expect(isExtensionOnlyReport(request([EXT, frame('<anonymous>', 3)]))).toBe(false);
    expect(isExtensionOnlyReport(request([]))).toBe(false);
    expect(isExtensionOnlyReport(request(['[native code]']))).toBe(false);
  });

  it('fails open on a report without a readable crash', () => {
    const none = createReportingRequest({ source: { type: 'crash', mechanism: 'uncaught' } });
    expect(allScriptFramesMatch(none, () => true)).toBe(false);
    const hostile = request([EXT]);
    Object.assign(hostile.report, { crash: { exception: { frames: 'x' } } });
    expect(allScriptFramesMatch(hostile, () => true)).toBe(false);
    Object.assign(hostile.report, { crash: { exception: { frames: [null, { data: null }, 5] } } });
    expect(allScriptFramesMatch(hostile, () => true)).toBe(false);
    Object.defineProperty(hostile.report, 'crash', {
      get() {
        throw new Error('revoked');
      },
    });
    expect(allScriptFramesMatch(hostile, () => true)).toBe(false);
    Object.defineProperty(hostile.report, 'crash', {
      value: { exception: { frames: new Array(1024).fill(frame(EXT)) } },
    });
    expect(allScriptFramesMatch(hostile, () => true)).toBe(true); // the limit itself is judged
    Object.defineProperty(hostile.report, 'crash', {
      value: { exception: { frames: new Array(1025).fill(frame(EXT)) } },
    });
    expect(allScriptFramesMatch(hostile, () => true)).toBe(false); // one more is too long to judge
    Object.defineProperty(hostile.report, 'crash', { value: { exception_type: 'native' } });
    expect(allScriptFramesMatch(hostile, () => true)).toBe(false);
  });
});

describe('createScriptUrlIgnorer', () => {
  it('drops when EVERY script frame matches a string (substring) or RegExp rule', () => {
    const ignore = createScriptUrlIgnorer([
      'cdn.chat.example',
      { source: '^https://w\\.', flags: '' },
    ]);
    expect(ignore(request(['https://cdn.chat.example/a.js', 'https://w.other/b.js']))).toBe(true);
  });

  it('keeps the report when any frame is not matched, the top frame included', () => {
    const ignore = createScriptUrlIgnorer(['cdn.chat.example']);
    expect(ignore(request(['https://cdn.chat.example/a.js', APP]))).toBe(false);
    expect(ignore(request([APP, 'https://cdn.chat.example/a.js']))).toBe(false);
  });

  it('never touches an explicit logException or a report with nothing to judge', () => {
    const ignore = createScriptUrlIgnorer(['cdn.chat.example']);
    expect(ignore(request(['https://cdn.chat.example/a.js'], 'programmatic', 'error'))).toBe(false);
    expect(ignore(request([]))).toBe(false);
  });

  it('with no usable rule drops nothing; a bad rule is skipped, the rest apply', () => {
    expect(createScriptUrlIgnorer([])(request([EXT]))).toBe(false);
    const ignore = createScriptUrlIgnorer([{ source: '(', flags: '' }, 'chat']);
    expect(ignore(request(['https://chat/a.js']))).toBe(true);
    expect(createScriptUrlIgnorer([{ source: '(', flags: '' }])(request([EXT]))).toBe(false);
  });

  it('RegExp flags are honoured, and the 1000-character limit is exact', () => {
    const ignore = createScriptUrlIgnorer([{ source: 'WIDGET', flags: 'i' }]);
    expect(ignore(request(['https://cdn.widget/a.js']))).toBe(true);
    const at = (n: number) => `https://widget/${'a'.repeat(n - 'https://widget/'.length)}`;
    expect(ignore(request([at(1000)]))).toBe(true);
    expect(ignore(request([at(1001)]))).toBe(false);
  });

  it("skips V8's async combinator pseudo-frame (no script behind `index 0`)", () => {
    expect(isExtensionOnlyReport(request([EXT, 'index 0', EXT]))).toBe(true);
    expect(isExtensionOnlyReport(request([EXT, 'index 12', APP]))).toBe(false);
    expect(isExtensionOnlyReport(request(['index 0']))).toBe(false);
    expect(isExtensionOnlyReport(request([EXT, 'index 0x', EXT]))).toBe(false); // not the pseudo-location
  });

  it('a g/y RegExp gives the same answer on every call, and a very long URL is never matched', () => {
    const ignore = createScriptUrlIgnorer([{ source: 'chat', flags: 'g' }]);
    const r = request(['https://chat/a.js']);
    expect([ignore(r), ignore(r), ignore(r)]).toEqual([true, true, true]);
    const long = `https://chat/${'a'.repeat(1100)}.js`;
    expect(ignore(request([long]))).toBe(false);
  });
});

describe('the cause chain is judged with the exception', () => {
  const withCause = (outer: string[], cause: string[] | null, depth = 1): ReportingRequest => {
    const r = request(outer);
    const crash = r.report.crash as unknown as { exception: Record<string, unknown> };
    let link = crash.exception;
    for (let i = 0; i < depth; i++) {
      const next: Record<string, unknown> = {
        name: 'Error',
        frames: (cause ?? []).map((source) => frame(source)),
      };
      link.cause = next;
      link = next;
    }
    return r;
  };

  it('an extension wrapper around an application error is kept; around an extension error it is dropped', () => {
    expect(isExtensionOnlyReport(withCause([EXT], [APP]))).toBe(false);
    expect(isExtensionOnlyReport(withCause([EXT], [EXT]))).toBe(true);
    expect(isExtensionOnlyReport(withCause([EXT], null))).toBe(true);
    const widget = createScriptUrlIgnorer(['cdn.widget']);
    expect(widget(withCause(['https://cdn.widget/a.js'], [APP]))).toBe(false);
    expect(widget(withCause(['https://cdn.widget/a.js'], ['https://cdn.widget/b.js']))).toBe(true);
  });

  it('a deep cause is judged up to the bound; a longer chain is not judged (sent)', () => {
    expect(isExtensionOnlyReport(withCause([EXT], [EXT], 10))).toBe(true);
    expect(isExtensionOnlyReport(withCause([EXT], [EXT], 11))).toBe(false);
  });

  it('a link with no frames at all says nothing (the rest is still judged)', () => {
    const r = withCause([EXT], [EXT]);
    const crash = r.report.crash as unknown as { exception: { cause: Record<string, unknown> } };
    crash.exception.cause.frames = undefined;
    expect(isExtensionOnlyReport(r)).toBe(true);
    crash.exception.cause.frames = null;
    expect(isExtensionOnlyReport(r)).toBe(true);
  });

  it('a cause whose frames cannot be read is not judged (sent)', () => {
    const r = withCause([EXT], [EXT]);
    const crash = r.report.crash as unknown as { exception: { cause: { frames: unknown } } };
    crash.exception.cause.frames = 'x';
    expect(isExtensionOnlyReport(r)).toBe(false);
  });
});

describe('exemptFromUrlFilters', () => {
  it('exempts one request from both filters; returns it', () => {
    const a = request([EXT]);
    const b = request([EXT]);
    expect(isUrlExempt(a)).toBe(false);
    expect(exemptFromUrlFilters(a)).toBe(a);
    expect(isUrlExempt(a)).toBe(true);
    expect(isUrlExempt(b)).toBe(false);
  });
});

describe('markUrlFiltered', () => {
  it('marks one request, and only that one; returns it', () => {
    const a = request([EXT]);
    const b = request([EXT]);
    expect(isUrlFiltered(a)).toBe(false);
    expect(markUrlFiltered(a)).toBe(a);
    expect(isUrlFiltered(a)).toBe(true);
    expect(isUrlFiltered(b)).toBe(false);
  });
  it('an own-extension frame is not an extension frame for the built-in rule; another extension still is', async () => {
    vi.resetModules();
    const Real = Error;
    class Fake extends Real {
      constructor(message?: string) {
        super(message);
        this.stack = 'Error\n    at x (chrome-extension://ownid/content.js:1:2)';
      }
    }
    vi.stubGlobal('Error', Fake);
    const mod = await import('./script-url-filter');
    vi.unstubAllGlobals();
    const own = 'chrome-extension://ownid/bundle.js';
    expect(mod.isExtensionOnlyReport(request([own]))).toBe(false);
    expect(mod.isExtensionOnlyReport(request([own, EXT]))).toBe(false);
    expect(mod.isExtensionOnlyReport(request([EXT]))).toBe(true);
    // the own extension's SDK frames (user: false) are the SDK's: skipped, not counted as an application script
    const ownSdk: CrashFrame = { ...frame(own), user: false };
    const foreign: CrashFrame = { ...frame(EXT), user: false };
    expect(mod.isExtensionOnlyReport(request([foreign, ownSdk, foreign]))).toBe(true);
    expect(mod.isExtensionOnlyReport(request([ownSdk]))).toBe(false); // nothing to judge
    expect(
      mod.createScriptUrlIgnorer(['chrome-extension://ownid'])(request([frame(own), ownSdk])),
    ).toBe(true);
    vi.resetModules();
  });

  it("skips the SDK's own non-user frames (its Promise hook) but not an extension's, which are non-user too", () => {
    const sdk: CrashFrame = { ...frame('https://app.example/bundle.js'), user: false };
    const ext: CrashFrame = { ...frame(EXT), user: false };
    expect(isExtensionOnlyReport(request([ext, sdk, ext]))).toBe(true);
    expect(isExtensionOnlyReport(request([sdk]))).toBe(false); // nothing to judge
    expect(isExtensionOnlyReport(request([ext, frame(APP)]))).toBe(false);
    const widget = createScriptUrlIgnorer(['cdn.widget']);
    const w: CrashFrame = frame('https://cdn.widget/a.js');
    expect(widget(request([w, sdk, w]))).toBe(true);
  });
});
