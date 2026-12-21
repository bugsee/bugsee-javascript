// Real-browser scenario for Long Animation Frames attribution (#506): feeds the real `collectLongAnimationFrames`
// a fake transaction in a real Chromium page and exposes what it recorded.
import { collectLongAnimationFrames } from '../../performance/src/long-animation-frames';

const recorded: { op: string; attributes?: Record<string, unknown> }[] = [];
const w = globalThis as unknown as Record<string, unknown>;
w.__loaf = () => recorded;
w.__supported = () =>
  (
    PerformanceObserver as unknown as { supportedEntryTypes: string[] }
  ).supportedEntryTypes.includes('long-animation-frame');
w.__block = () => {
  const button = document.createElement('button');
  button.id = 'go';
  button.addEventListener('click', function blockingHandler() {
    const end = performance.now() + 150;
    while (performance.now() < end) {
      /* spin: a deliberately long task */
    }
  });
  document.body.appendChild(button);
  button.click();
};
w.__blockImg = () => {
  const img = document.createElement('img');
  img.onerror = function blockingImgHandler() {
    const end = performance.now() + 150;
    while (performance.now() < end) {
      /* spin */
    }
  };
  img.src = '/__404__/pic.png?q].token=SECRETQUERY';
  document.body.appendChild(img);
};
collectLongAnimationFrames(
  {
    PerformanceObserver: PerformanceObserver as never,
    performance: performance as never,
    queueMicrotask,
  },
  {
    recordChildSpan: (op: string, o: { attributes?: Record<string, unknown> }) => {
      recorded.push({ op, attributes: o.attributes });
    },
  } as never,
);
w.__ready = true;
