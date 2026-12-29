// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';

// The composer tells its source whether it has anything of its own that a later change could move (`quiet.ts`).

const seen = vi.hoisted(() => ({ idle: undefined as (() => boolean) | undefined }));
vi.mock('./obscuring-source', async (original) => {
  const real = await original<typeof import('./obscuring-source')>();
  return {
    ...real,
    createObscuringSource: (options: Parameters<typeof real.createObscuringSource>[0]) => {
      seen.idle = options.idle;
      return real.createObscuringSource(options);
    },
  };
});

const composers: Array<{ stop(): void }> = [];
afterEach(() => {
  for (const composer of composers.splice(0)) composer.stop();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

const make = () => {
  const composer = createObscuringComposer({
    document: document as never,
    window: window as never,
    isTopFrame: true,
    onCompose: () => undefined,
  });
  composers.push(composer);
  composer.start();
  return composer;
};

describe('the composer’s idle answer', () => {
  it('is idle with no child frame heard from', () => {
    make();
    expect(seen.idle?.()).toBe(true);
  });

  it('is not idle once a child has reported', () => {
    const listen = vi.spyOn(window, 'addEventListener');
    make();
    const onMessage = listen.mock.calls.find(([type]) => type === 'message')?.[1] as (
      event: unknown,
    ) => void;
    // a direct child of this window, with no frame element the page could show for it
    onMessage({ data: { __bugsee_secure_bubble: 1, areas: [] }, source: { parent: window } });
    expect(seen.idle?.()).toBe(false);
  });

  it('is not idle where the frames could not be attached to', () => {
    vi.spyOn(document, 'querySelectorAll').mockImplementation(() => {
      throw new Error('unreadable');
    });
    make();
    expect(seen.idle?.()).toBe(false);
  });
});

// A root built outside the page is known before it can be hooked: `shadow.roots()` lists it once its host is in the page,
// and the batch that brings the host holds nothing to mask.
describe('a shadow root that comes to the page with nothing to mask', () => {
  it('hears its frames load from then on', async () => {
    document.body.innerHTML = '<div id="base"></div>';
    make();
    const host = document.createElement('div');
    const root = host.attachShadow({ mode: 'open' });
    const listen = vi.spyOn(root, 'addEventListener');
    root.innerHTML = '<p>later</p>';
    await new Promise((r) => setTimeout(r, 150)); // the sample that follows the new root
    const loads = () => listen.mock.calls.filter(([type]) => type === 'load').length;
    expect(loads()).toBe(0);
    document.getElementById('base')?.append(host);
    await new Promise((r) => setTimeout(r, 0));
    expect(loads()).toBe(1);
  });
});
