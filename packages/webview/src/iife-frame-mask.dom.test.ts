// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { getShadowTracker } from './shadow-roots';

describe('evaluating the masking-only sub-frame script (document start)', () => {
  it('wraps attachShadow immediately, so a closed root made before launch() is already tracked', async () => {
    const before = Element.prototype.attachShadow;
    await import('./iife-frame-mask');
    expect(Element.prototype.attachShadow).not.toBe(before);
    const host = document.body.appendChild(document.createElement('div'));
    const root = host.attachShadow({ mode: 'closed' });
    expect(getShadowTracker().all().includes(root)).toBe(true);
  });
});
