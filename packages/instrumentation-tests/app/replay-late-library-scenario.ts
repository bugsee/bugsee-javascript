// The page script of `test/replay-late-library.browser.e2e.ts` (#970): the REAL rrweb record bundle (`@bugsee/rrweb`),
// loaded BEFORE the page loads a library that replaces built-ins, with every emitted event collected on `window.__rc.events`.
import { type eventWithTime, record } from '@bugsee/rrweb';

const w = window as unknown as {
  __rc: { events: eventWithTime[]; start(options: Record<string, unknown>): void };
};

w.__rc = {
  events: [],
  start(options) {
    record({
      ...options,
      emit: (event: eventWithTime) => {
        w.__rc.events.push(event);
      },
    } as never);
  },
};
