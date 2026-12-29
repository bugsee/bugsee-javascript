// @vitest-environment jsdom
import { forgetRecentReplacements } from '@bugsee/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createObscuringSource } from './obscuring-source';
import type { SecureArea } from './protocol';

// #829: the source used to observe `document.body` only, so a node added under <html>, or into a body that
// was replaced after start, was never reported. The observation root is now the DOCUMENT, whose subtree is the
// whole tree including a replaced root element.

beforeEach(() => {
  forgetRecentReplacements();
  document.body.innerHTML = '';
});
afterEach(() => {
  document.documentElement.innerHTML = '<head></head><body></body>';
});

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

const secret = (): HTMLInputElement => {
  const input = document.createElement('input');
  input.type = 'password';
  return input;
};

function boot(): { onChange: ReturnType<typeof vi.fn>; stop: () => void } {
  const onChange = vi.fn<(areas: SecureArea[]) => void>();
  const src = createObscuringSource({ document: document as never, onChange });
  src.start();
  return { onChange, stop: () => src.stop() };
}

describe('the obscuring source observes the whole document (#829)', () => {
  it('reports a secure field appended directly under <html>', async () => {
    const { onChange, stop } = boot();
    document.documentElement.appendChild(secret());
    await tick();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]?.[0]).toHaveLength(1);
    stop();
  });

  it('reports a secure field inside a body replaced after start', async () => {
    const { onChange, stop } = boot();
    const next = document.createElement('body');
    next.appendChild(secret());
    document.documentElement.replaceChild(next, document.body);
    await tick();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]?.[0]).toHaveLength(1);
    onChange.mockClear();
    // and the NEW body is watched too: a later field inside it is seen
    next.appendChild(secret());
    await tick();
    expect(onChange.mock.calls.at(-1)?.[0]).toHaveLength(2);
    stop();
  });

  it('reports a field after the whole root element was replaced (document.replaceChild)', async () => {
    const { onChange, stop } = boot();
    const html = document.createElement('html');
    html.innerHTML = '<head></head><body></body>';
    html.querySelector('body')?.appendChild(secret());
    document.replaceChild(html, document.documentElement);
    await tick();
    expect(onChange).toHaveBeenCalled();
    expect(onChange.mock.calls.at(-1)?.[0]).toHaveLength(1);
    onChange.mockClear();
    html.querySelector('body')?.appendChild(secret());
    await tick();
    expect(onChange.mock.calls.at(-1)?.[0]).toHaveLength(2);
    stop();
  });

  it('reports a .bugsee-hide node appended under <html>', async () => {
    const { onChange, stop } = boot();
    const div = document.createElement('div');
    div.className = 'bugsee-hide';
    document.documentElement.appendChild(div);
    await tick();
    expect(onChange.mock.calls.at(-1)?.[0]).toHaveLength(1);
    stop();
  });

  it('notifies onDomChange for a mutation outside the body (frame admission cache dirtied)', async () => {
    const onDomChange = vi.fn();
    const src = createObscuringSource({
      document: document as never,
      onChange: () => undefined,
      onDomChange,
    });
    src.start();
    document.documentElement.appendChild(document.createElement('iframe'));
    await tick();
    expect(onDomChange).toHaveBeenCalledTimes(1);
    src.stop();
  });

  it('one batch of N mutations is ONE page scan, not N (bounded cost)', async () => {
    // something to know of: a page without anything to mask is not scanned at all (`quiet.ts`)
    document.body.appendChild(document.createElement('input')).type = 'password';
    const spy = vi.spyOn(document, 'querySelectorAll');
    const src = createObscuringSource({ document: document as never, onChange: () => undefined });
    src.start();
    spy.mockClear();
    document.documentElement.appendChild(document.createElement('i'));
    await tick();
    const one = spy.mock.calls.length;
    expect(one).toBeGreaterThan(0);
    spy.mockClear();
    for (let i = 0; i < 200; i++) {
      document.documentElement.appendChild(document.createElement('i'));
    }
    await tick();
    expect(spy.mock.calls.length).toBe(one);
    src.stop();
    spy.mockRestore();
  });

  it('a revoked observer is reported, never thrown out of start()', () => {
    const onError = vi.fn();
    class Bad {
      observe(): void {
        throw new Error('revoked');
      }
      disconnect(): void {}
    }
    const src = createObscuringSource({
      document: document as never,
      onChange: () => undefined,
      mutationObserver: Bad as never,
      onError,
    });
    expect(() => src.start()).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
    src.stop();
  });

  it('resize-observes the NEW body after a replacement, once (layout-only changes there are seen)', async () => {
    const observed: unknown[] = [];
    class FakeResize {
      observe(el: unknown): void {
        observed.push(el);
      }
      disconnect(): void {}
    }
    const src = createObscuringSource({
      document: document as never,
      onChange: () => undefined,
      resizeObserver: FakeResize as never,
    });
    src.start();
    expect(observed).toEqual([document.documentElement, document.body]);
    const next = document.createElement('body');
    document.documentElement.replaceChild(next, document.body);
    await tick();
    document.documentElement.appendChild(document.createElement('i'));
    await tick();
    expect(observed).toEqual([document.documentElement, observed[1], next]); // once, not per batch
    src.stop();
  });

  it('a batch that does not replace the body does not re-observe it', async () => {
    const observed: unknown[] = [];
    class FakeResize {
      observe(el: unknown): void {
        observed.push(el);
      }
      disconnect(): void {}
    }
    const src = createObscuringSource({
      document: document as never,
      onChange: () => undefined,
      resizeObserver: FakeResize as never,
    });
    src.start();
    document.documentElement.appendChild(document.createElement('i'));
    await tick();
    expect(observed).toEqual([document.documentElement, document.body]);
    src.stop();
  });

  it('survives a document with NO body: the batch still posts (a ResizeObserver refuses null)', async () => {
    class StrictResize {
      observe(el: unknown): void {
        if (el == null) {
          throw new TypeError('not an element');
        }
      }
      disconnect(): void {}
    }
    const onChange = vi.fn();
    const src = createObscuringSource({
      document: document as never,
      onChange,
      resizeObserver: StrictResize as never,
    });
    src.start();
    // ONE batch: the body goes away and a secret arrives
    document.body.remove();
    document.documentElement.appendChild(secret());
    await tick();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]?.[0]).toHaveLength(1);
    src.stop();
  });
});
