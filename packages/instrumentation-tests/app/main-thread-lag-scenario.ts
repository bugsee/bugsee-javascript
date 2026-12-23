// Real-browser scenario for the main-thread lag calibration (#628): the real ProcessTracker on a real page, sampling every
// 100 ms so a short test sees many readings. Exposes every lag reading and a deliberate main-thread block.
import { applicationTrackerFor, processTrackerFor } from '../../trackers/src/browser';

const readings: number[] = [];
const w = globalThis as unknown as Record<string, unknown>;
w.__lags = () => readings;
w.__clear = () => {
  readings.length = 0;
};
w.__block = (ms: number) => {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    /* spin: a deliberately blocked main thread */
  }
};
// Desktop engines do not show iOS Safari's timer coalescing, so it is SIMULATED: every period is stretched by a constant
// 20 ms (each tick re-arms after it fires, like a coalescing engine), so drift alone reads a constant ~20 ms.
const SLACK_MS = 20;
processTrackerFor({
  scheduler: {
    setInterval: (cb, ms) => {
      let handle: number;
      const arm = () => {
        handle = setTimeout(() => {
          arm();
          cb();
        }, ms + SLACK_MS) as unknown as number;
      };
      arm();
      return { cancel: () => clearTimeout(handle) };
    },
    clearInterval: (h) => (h as { cancel(): void }).cancel(),
  },
  window,
  document,
  performance,
  lifecycle: applicationTrackerFor({ window, document }),
  intervalMs: 100,
}).on('mainThreadLag', ({ lagMs }) => {
  readings.push(lagMs);
});
w.__ready = true;
