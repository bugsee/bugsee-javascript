import { afterEach, describe, expect, it, vi } from 'vitest';
import { forgetSharedRegistries } from './shared-registry';

// Two COPIES of core in one process (the ESM and CJS builds, two installs, a package that inlined it): what one copy's code registers,
// the other copy's client must see. Each test loads core's modules twice (`vi.resetModules` between the imports: two module instances)
// and writes through the first, reads through the second.
type Crash = typeof import('./crash');
type Limiter = typeof import('./detected-report-limiter');
type Reporting = typeof import('./reporting');

async function twoCopies<T>(load: () => Promise<T>): Promise<[T, T]> {
  vi.resetModules();
  const first = await load();
  vi.resetModules();
  const second = await load();
  expect(second).not.toBe(first);
  return [first, second];
}

describe('core registries are shared by every copy of core in the process', () => {
  afterEach(() => forgetSharedRegistries());

  it("the SDK's frame locations: registered by one copy, never the user's in the other", async () => {
    const [writer, reader] = await twoCopies<Crash>(() => import('./crash'));
    const frame = { function: 'wrap', file: 'https://app.test/bundle.js', line: 3, column: 7 };
    expect(reader.isUserFrame(frame)).toBe(true);
    writer.markSdkFrames([frame]);
    expect(reader.isUserFrame(frame)).toBe(false);
  });

  it('a probe taken by one copy is resolved by the other copy, and is not taken again by it', async () => {
    const [writer, reader] = await twoCopies<Crash>(() => import('./crash'));
    const probe = (crash: Crash): void => crash.markSdkWrapper((thrower) => thrower());
    probe(writer);
    const pending = (): number => {
      const parse = vi.fn(() => []);
      reader.buildCrashJson(new Error('x'), { parseStack: parse });
      return parse.mock.calls.length - 1; // one outer parse per pending probe, then the report's own stack
    };
    expect(pending()).toBe(1); // the writer's probe is pending in the reader (and that report resolved it)
    probe(reader); // the same probe from the other copy: a repeat of one already taken
    expect(pending()).toBe(0);
  });

  it("the display-only context: attached through one copy, shown by the other copy's report and description", async () => {
    const [writer, reader] = await twoCopies<Crash>(() => import('./crash'));
    const error = new Error('boom');
    const context = new Error('React component stack:');
    context.stack = 'React component stack:\n    in Widget';
    expect(writer.attachDisplayOnlyContext(error, context)).toBe(true);
    expect(reader.displayOnlyContextOf(error)).toBe(context);
    const link = reader.buildCrashJson(error).exception.cause;
    expect(link?.reason).toBe('React component stack:');
    expect(link?.display_only).toBe(true);
  });

  it('flood control: an exempt mark, a carried note and a note count set by one copy are read by the other', async () => {
    const [writer, reader] = await twoCopies<Limiter>(() => import('./detected-report-limiter'));
    const { createReportingRequest } = await import('./reporting');
    const request = () =>
      createReportingRequest({
        source: { type: 'error', mechanism: 'unhandledrejection' },
        summary: 's',
      });
    const marked = writer.exemptFromFloodControl(request());
    expect(reader.floodControlExemption(marked)).toBe('marked');
    const limiter = reader.createDetectedReportLimiter(
      { wallNow: () => 0, monotonicNow: () => 0 },
      { perSignature: 1, perSignatureWindowMs: 1000, maxReports: 100, maxReportsWindowMs: 1000 },
    );
    const sent = limiter.admit(request());
    sent.commit();
    expect(limiter.admit(writer.carryFloodNote(request(), 4)).admitted).toBe(false); // dropped: itself + the 4 it carried
    const other = createReportingRequest({
      source: { type: 'error', mechanism: 'unhandledrejection' },
      summary: 'other',
    });
    expect(limiter.admit(other).note).toContain('5 detected reports');
    expect(writer.floodNoteCount(other)).toBe(5);
  });

  it("a request's DERIVED severity, marked by the copy that built it, is known to the other copy's client", async () => {
    const [writer, reader] = await twoCopies<Reporting>(() => import('./reporting'));
    const request = writer.createReportingRequest({ source: { type: 'error' }, summary: 's' });
    expect(reader.hasDefaultSeverity(request.report)).toBe(true);
  });

  it("an upgrade-only request, built by one copy, names its target for the other copy's client", async () => {
    const [writer, reader] = await twoCopies<Reporting>(() => import('./reporting'));
    const earlier = writer.createReportingRequest({ source: { type: 'error' } });
    const request = writer.createReportingRequest({
      source: { type: 'crash' },
      upgradeOf: earlier,
    });
    expect(reader.upgradeTargetOf(request)).toBe(earlier);
  });
});
