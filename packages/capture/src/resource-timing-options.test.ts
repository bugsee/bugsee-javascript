import { describe, expect, it } from 'vitest';
import { deferredWrites } from './deferred-writes';
import { resolveResourceTimingInstall } from './resource-timing-options';

describe('resolveResourceTimingInstall', () => {
  it('uses the per-launcher default when the option is absent', () => {
    expect(
      resolveResourceTimingInstall({ value: undefined, defaultOn: true, durationSec: 60 })
        .captureResourceTiming,
    ).toBe(true);
    expect(
      resolveResourceTimingInstall({ value: undefined, defaultOn: false, durationSec: 60 })
        .captureResourceTiming,
    ).toBe(false);
  });

  it('an explicit boolean wins over the default', () => {
    expect(
      resolveResourceTimingInstall({ value: false, defaultOn: true, durationSec: 60 })
        .captureResourceTiming,
    ).toBe(false);
    expect(
      resolveResourceTimingInstall({ value: true, defaultOn: false, durationSec: 60 })
        .captureResourceTiming,
    ).toBe(true);
  });

  it.each([
    null,
    0,
    1,
    '',
    'true',
    'false',
    {},
  ])('fails closed on the non-boolean %j and reports it once', (value) => {
    const reported: string[] = [];
    const out = resolveResourceTimingInstall({
      value,
      defaultOn: true,
      durationSec: 60,
      report: (e) => reported.push(e.message),
    });
    expect(out.captureResourceTiming).toBe(false);
    expect(reported).toHaveLength(1);
    expect(reported[0]).toContain('captureResourceTiming');
  });

  it('derives the window and the rate from duration and maxDataSize, and passes urlKey / onLimit through', () => {
    const reported: string[] = [];
    const out = resolveResourceTimingInstall({
      value: true,
      defaultOn: false,
      durationSec: 30,
      maxDataSizeBytes: 1024 * 1024,
      urlKey: true,
      report: (e) => reported.push(e.message),
    });
    expect(out.resourceTiming).toMatchObject({ recordingWindowMs: 30_000, urlKey: true });
    out.resourceTiming?.onLimit?.('cap reached');
    expect(reported).toEqual(['cap reached']);
    expect(out.resourceTiming?.ratePerSecond).toBeCloseTo(1.31, 1); // 3 % of 1 MiB / 0.8 KB = 39 resources per 30 s
  });

  it('passes group through, and leaves it out unless given', () => {
    const group = (run: () => void) => run();
    const base = { value: true, defaultOn: false, durationSec: 60 };
    expect(resolveResourceTimingInstall({ ...base, group }).resourceTiming?.group).toBe(group);
    expect(resolveResourceTimingInstall(base).resourceTiming).not.toHaveProperty('group');
  });

  it('passes defer through, and leaves it out unless given', () => {
    const defer = deferredWrites(() => () => {});
    const base = { value: true, defaultOn: false, durationSec: 60 };
    expect(resolveResourceTimingInstall({ ...base, defer }).resourceTiming?.defer).toBe(defer);
    expect(resolveResourceTimingInstall(base).resourceTiming).not.toHaveProperty('defer');
  });

  it('leaves urlKey and onLimit out unless given (browser capture never carries urlKey)', () => {
    const out = resolveResourceTimingInstall({ value: true, defaultOn: true, durationSec: 60 });
    expect(out.resourceTiming).not.toHaveProperty('urlKey');
    expect(out.resourceTiming).not.toHaveProperty('onLimit');
    expect(out.resourceTiming?.ratePerSecond).toBe(10);
  });

  it('the cap report is a NOTICE, distinguishable from an SDK failure (name, code, kind); an invalid option is a plain error', () => {
    const got: Error[] = [];
    const out = resolveResourceTimingInstall({
      value: 'yes',
      defaultOn: true,
      durationSec: 60,
      report: (e) => got.push(e),
    });
    out.resourceTiming?.onLimit?.('rows stopped');
    const [invalid, cap] = got as [Error, Error & { code?: string; kind?: string }];
    expect(invalid.name).toBe('Error');
    expect(invalid).not.toHaveProperty('kind');
    expect(cap).toBeInstanceOf(Error);
    expect([cap.name, cap.code, cap.kind, cap.message]).toEqual([
      'BugseeNotice',
      'resource_timing_cap',
      'notice',
      'rows stopped',
    ]);
  });
});
