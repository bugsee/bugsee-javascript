// The page script of `test/replay-canvas-blocked.browser.e2e.ts` (issue #379): the REAL rrweb record bundle
// (`@bugsee/rrweb`) recording canvas at every-draw-call fidelity, with every emitted event collected on
// `window.__rc.events` for the harness to inspect.
import { type eventWithTime, record } from '@bugsee/rrweb';

interface Controller {
  events: unknown[];
  start(options: Record<string, unknown>): void;
  stop(): void;
}

const w = window as unknown as { __rc: Controller };
let stopRecord: (() => void) | undefined;

w.__rc = {
  events: [],
  start(options) {
    stopRecord = record({
      ...options,
      emit: (event: eventWithTime) => {
        w.__rc.events.push(event);
      },
    } as never) as (() => void) | undefined;
  },
  stop() {
    stopRecord?.();
    stopRecord = undefined;
  },
};
