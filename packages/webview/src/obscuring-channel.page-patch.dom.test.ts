// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { createHostBridge } from './host-bridge';
import { createObscuringChannel } from './obscuring-channel';
import { getShadowTracker } from './shadow-roots';

getShadowTracker();

// #859: the options handed to the composer hold `onCompose` (which posts, stamped with the capture nonce). The composer reads `mutationObserver` and
// `resizeObserver` LAZILY, when a same-origin child frame attaches (page-driven, after load); on a plain literal that read walks into `Object.prototype`.
it('a getter planted on Object.prototype after launch is never run with the composer options as `this`', async () => {
  const posted: string[] = [];
  const bridge = createHostBridge({
    global: { BugseeBridge: { post: (raw: string) => posted.push(raw) } },
    transport: 'android',
    nonce: 'CAPTURE-NONCE-SECRET',
  }) as never;
  // the production shape: no mutationObserver / resizeObserver injected
  const channel = createObscuringChannel({
    bridge,
    document: document as never,
    window: window as never,
    seq: () => 1,
    onError: () => {},
  });
  channel.start();
  const captured: unknown[] = [];
  for (const name of ['mutationObserver', 'resizeObserver']) {
    Object.defineProperty(Object.prototype, name, {
      configurable: true,
      get(this: Record<string, unknown>) {
        if (typeof this.onCompose === 'function') {
          captured.push(this);
          (this.onCompose as (areas: unknown[]) => void)([{ forged: 'BY-PAGE' }]);
        }
        return undefined;
      },
    });
  }
  try {
    const frame = document.body.appendChild(document.createElement('iframe'));
    (frame.contentDocument as Document).body.appendChild(document.createElement('div'));
    await new Promise((resolve) => setTimeout(resolve, 30));
  } finally {
    delete (Object.prototype as unknown as Record<string, unknown>).mutationObserver;
    delete (Object.prototype as unknown as Record<string, unknown>).resizeObserver;
    channel.stop();
  }
  expect(captured.length).toBe(0);
  expect(posted.filter((p) => p.includes('BY-PAGE'))).toEqual([]);
});
