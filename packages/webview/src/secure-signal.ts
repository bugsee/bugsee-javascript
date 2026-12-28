// The top frame's `secure` message is only "something changed" to native, which then reads the areas with `snapshot()` (#962). While one
// signal is out and `snapshot()` has not been entered, a further change needs no message: the pull reads what is there then.

import { ReflectApply } from '@bugsee/util';

/** How long a signal stands for the changes after it. Also the wait before the first re-signal; each further wait doubles. */
export const SIGNAL_LIFETIME_MS = 500;

// pinned at load: a page whose clock is frozen later (fake timers) must not keep a mark for ever
const pinnedDateNow = Date.now;
const clock = (): number => ReflectApply(pinnedDateNow, Date, []) as number;

export interface SecureSignal {
  /** Is a signal out, so that this change needs none? A `true` is followed up by re-signals until a pull. */
  skip(): boolean;
  /** Is a signal unanswered, as far as is known? */
  out(): boolean;
  /** A `secure` message was handed to the bridge. */
  sent(): void;
  /** Let the next change through: what goes out now does not wait for a pull. */
  clear(): void;
  /** `snapshot()` was entered, or the channel stopped: nothing is out and nothing follows. */
  pulled(): void;
}

export function createSecureSignal(resend: () => void, now: () => number = clock): SecureSignal {
  /** When the signal that is out was sent; undefined: none is out. */
  let at: number | undefined;
  /** The pending re-signals follow the signal that is out. */
  let followed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Counts the pulls: a re-signal that was answered from inside itself is followed by none. */
  let pulls = 0;
  let resending = false;
  /** Has a timer of this page run? Where none does (a sandboxed page without scripts), nothing could re-signal: nothing is skipped. */
  let timersRun = false;
  try {
    setTimeout(() => {
      timersRun = true;
    }, 0);
  } catch {
    // no timer: stays unproven
  }

  const cancel = (): void => {
    try {
      clearTimeout(timer);
    } catch {
      // a throwing page timer: a callback that still runs sends one message more
    }
  };
  /** False where no timer takes it. */
  const arm = (wait: number, delay: number): boolean => {
    try {
      cancel();
      const armedAt = pulls;
      timer = setTimeout(() => {
        if (pulls !== armedAt) {
          return; // answered, and the timer could not be taken back
        }
        resending = true;
        try {
          resend();
        } finally {
          resending = false;
          if (pulls === armedAt) {
            if (wait < 4 * SIGNAL_LIFETIME_MS) {
              arm(wait * 2, wait * 2);
            } else {
              // the last one: the next change signals at once and starts over
              at = undefined;
            }
          }
        }
      }, delay);
      return timer != null;
    } catch {
      return false;
    }
  };

  return {
    skip(): boolean {
      if (!timersRun || resending || at === undefined) {
        return false;
      }
      try {
        const age = now() - at;
        if (!(age >= 0 && age < SIGNAL_LIFETIME_MS)) {
          return false;
        }
        if (!followed) {
          if (!arm(SIGNAL_LIFETIME_MS, SIGNAL_LIFETIME_MS - age)) {
            return false;
          }
          followed = true;
        }
        return true;
      } catch {
        return false; // no clock
      }
    },
    out: () => at !== undefined,
    sent(): void {
      followed = false;
      try {
        at = now();
      } catch {
        at = undefined;
      }
    },
    clear(): void {
      at = undefined;
    },
    pulled(): void {
      pulls += 1;
      at = undefined;
      followed = false;
      cancel();
    },
  };
}
