/** The globals {@link nextTask} uses; the real ones by default. */
export interface NextTaskGlobals {
  MessageChannel?: typeof MessageChannel;
  setTimeout?: (callback: () => void, ms: number) => unknown;
}

/**
 * Resolves in a LATER task than its caller's (never in one of its microtasks): a `MessageChannel` message, which a background tab does
 * not throttle the way it does a timer, else a 0 ms timer. Never rejects and never hangs: with neither, it resolves at once.
 *
 * Round 15: what `logException` holds its report for, so that a window `error` event of the SAME task (the application's
 * `catch (e) { logException(e); throw e }`) can still make it the crash. WebKit runs the queued microtasks before it fires that event, so
 * waiting out microtasks is not enough there; one task is.
 */
export function nextTask(
  globals: NextTaskGlobals = globalThis as unknown as NextTaskGlobals,
): Promise<void> {
  return new Promise<void>((resolve) => {
    const Channel = globals.MessageChannel;
    if (Channel !== undefined) {
      try {
        const channel = new Channel();
        channel.port1.onmessage = () => {
          channel.port1.close();
          channel.port2.close();
          resolve();
        };
        channel.port2.postMessage(null);
        return;
      } catch {
        // a page that blocks it: the timer below
      }
    }
    const timer = globals.setTimeout;
    if (timer !== undefined) {
      try {
        timer(resolve, 0);
        return;
      } catch {
        // no timers either: at once
      }
    }
    resolve();
  });
}
