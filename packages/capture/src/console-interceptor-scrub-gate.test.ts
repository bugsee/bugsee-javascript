import * as core from '@bugsee/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { formatConsoleArgs } from './console-interceptor';

// The scrubber leaves non-frame text as it is, so the stack-shaped gate in front of it is a COST gate: the output alone cannot tell a gated
// call from an ungated one. This file watches the scrubber itself, to pin that ordinary console text never reaches it (#707).
vi.mock('@bugsee/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@bugsee/core')>();
  return { ...original, scrubStackTextBounded: vi.fn(original.scrubStackTextBounded) };
});

const scrub = vi.mocked(core.scrubStackTextBounded);
beforeEach(() => {
  scrub.mockClear();
});

describe('the stack-shaped gate in front of the scrubber (#707)', () => {
  it('an ordinary string, nested or not, never reaches the scrubber', () => {
    formatConsoleArgs([
      'hello https://h.example/a?token=abc',
      { note: 'at 10:30:45', n: 1 },
      [1, 'x'],
    ]);
    expect(scrub).not.toHaveBeenCalled();
  });

  it('a stack string, a nested stack string and a nested Error each reach it', () => {
    const stack = 'Error: x\n    at f (/a.js:1:2)';
    formatConsoleArgs([stack]);
    expect(scrub).toHaveBeenCalledTimes(1);
    formatConsoleArgs([{ stack }]);
    expect(scrub).toHaveBeenCalledTimes(2);
    formatConsoleArgs([{ err: Object.assign(new Error('x'), { stack }) }]);
    expect(scrub).toHaveBeenCalledTimes(3);
  });
});
