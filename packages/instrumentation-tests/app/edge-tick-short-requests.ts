// Fixture Worker (#302): the capture-store tick scheduled through the vercel-edge deferred timers, on REAL workerd.
// workerd cancels a timer when the request that created it ends, so a 1s tick started inside a ~100ms request
// never fires. Each request does what a capture write does (`retry()`) and reports how many ticks have run.
import { createDeferredTimers } from '../../vercel-edge/src/deferred-timers';

let ticks = 0;
const timers = createDeferredTimers({
  setInterval: (callback, ms) => setInterval(callback, ms),
  clearInterval: (handle) => clearInterval(handle as number),
});
// Launched at MODULE SCOPE like the edge adapters do: workerd refuses the timer here, so it is held.
timers.scheduler.setInterval(() => {
  ticks += 1;
}, 1000);

export default {
  async fetch(): Promise<Response> {
    timers.retry();
    await new Promise((resolve) => setTimeout(resolve, 100)); // a SHORT request, far below the 1s tick period
    return new Response(String(ticks));
  },
};
