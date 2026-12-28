import { describe, expect, it, vi } from 'vitest';
import {
  coverSensitiveLatch,
  isSensitiveLatchCovered,
  setSensitiveLatchWatcher,
} from './sensitive-latch-cover';

const watcher = () => ({
  covering: vi.fn(),
  latched: vi.fn(),
  follow: vi.fn(),
  uncovered: vi.fn(),
});

describe('sensitive latch cover', () => {
  it('counts the covers of each target, a release once', () => {
    const target = {};
    const other = {};
    expect(isSensitiveLatchCovered(target)).toBe(false);
    const one = coverSensitiveLatch(target);
    const two = coverSensitiveLatch(target);
    expect(isSensitiveLatchCovered(target)).toBe(true);
    expect(isSensitiveLatchCovered(other)).toBe(false);
    one.release();
    one.release();
    expect(isSensitiveLatchCovered(target)).toBe(true);
    two.release();
    expect(isSensitiveLatchCovered(target)).toBe(false);
  });

  it('tells the watcher of each latch, and once when the last cover ends', () => {
    const target = {};
    const seen = watcher();
    const early = coverSensitiveLatch(target); // before there is a watcher
    early.latched();
    setSensitiveLatchWatcher(target, seen);
    const late = coverSensitiveLatch(target);
    late.latched();
    expect(seen.latched).toHaveBeenCalledTimes(1);
    early.release();
    expect(seen.uncovered).not.toHaveBeenCalled();
    late.release();
    late.release();
    expect(seen.uncovered).toHaveBeenCalledTimes(1);
  });

  it('tells the watcher of every cover before it stands, a second one too', () => {
    const target = {};
    const seen = watcher();
    const covered: boolean[] = [];
    seen.covering.mockImplementation(() => void covered.push(isSensitiveLatchCovered(target)));
    setSensitiveLatchWatcher(target, seen);
    const one = coverSensitiveLatch(target);
    const two = coverSensitiveLatch(target);
    expect(covered).toEqual([false, true]);
    one.release();
    two.release();
  });

  it('hands the watcher every root the coverer follows', () => {
    const target = {};
    const seen = watcher();
    const cover = coverSensitiveLatch(target);
    cover.follow({}); // no watch yet: nothing to do
    setSensitiveLatchWatcher(target, seen);
    const root = {};
    cover.follow(root);
    expect(seen.follow.mock.calls).toEqual([[root]]);
    cover.release();
  });

  it('tells a watcher that ended nothing', () => {
    const target = {};
    const seen = watcher();
    setSensitiveLatchWatcher(target, seen);
    const cover = coverSensitiveLatch(target);
    setSensitiveLatchWatcher(target, undefined);
    cover.latched();
    cover.release();
    expect([seen.latched.mock.calls.length, seen.uncovered.mock.calls.length]).toEqual([0, 0]);
  });
});
