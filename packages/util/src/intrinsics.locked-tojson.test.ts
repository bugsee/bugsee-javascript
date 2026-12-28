import { describe, expect, it } from 'vitest';
import { JSONStringify } from './intrinsics';

// What is defined here stays for the life of the test worker, which is this file's alone.
describe('JSONStringify where a library toJSON cannot be set aside (#912)', () => {
  it('does not throw of its own, and leaves it where it is', () => {
    const locked = function (this: unknown[]): string {
      return this.length === 1 && this[0] === 1 ? '[1]' : 'locked';
    };
    Object.defineProperty(Array.prototype, 'toJSON', { value: locked });
    const out = JSONStringify([2, 3]);
    const kept = Object.getOwnPropertyDescriptor(Array.prototype, 'toJSON')?.value;
    expect(out).toBe('"locked"'); // the page's own output
    expect(kept).toBe(locked);
  });
});
