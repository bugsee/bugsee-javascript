import { MathMin } from '@bugsee/util';
import type { WebVitalsEnv } from './env';

// First-hidden-time watcher (reimplemented from web-vitals lib/getVisibilityWatcher — design reference).
// Paint metrics (FCP/LCP) drop entries that occur AFTER the page was first hidden, so a tab loaded in the
// background does not report a bogus paint time. firstHiddenTime = 0 if hidden at creation, the clock at
// the first hidden transition otherwise, else Infinity (never hidden).

export interface VisibilityWatcher {
  readonly firstHiddenTime: number;
  /** Remove the listeners (teardown on client.stop()). */
  dispose(): void;
}

export function createVisibilityWatcher(env: WebVitalsEnv): VisibilityWatcher {
  let firstHiddenTime = env.document?.visibilityState === 'hidden' ? 0 : Number.POSITIVE_INFINITY;
  const markHidden = () => {
    firstHiddenTime = MathMin(firstHiddenTime, env.performance?.now() ?? 0);
  };
  const onVisibilityChange = (): void => {
    if (env.document?.visibilityState === 'hidden') markHidden();
  };
  env.document?.addEventListener('visibilitychange', onVisibilityChange, { capture: true });
  env.window?.addEventListener('pagehide', markHidden, { capture: true });
  return {
    dispose() {
      env.document?.removeEventListener?.('visibilitychange', onVisibilityChange, {
        capture: true,
      });
      env.window?.removeEventListener?.('pagehide', markHidden, { capture: true });
    },
    get firstHiddenTime() {
      return firstHiddenTime;
    },
  };
}
