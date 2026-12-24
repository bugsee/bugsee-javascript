import { neverThrow } from '@bugsee/core';

/**
 * Whether `win` is the TOP frame of its WebView (the page itself), as opposed to a sub-frame.
 *
 * `top` is unforgeable but can throw across origins: an unreadable frame relationship counts as the top frame, and is
 * reported. No window at all is the top frame too. It is compared with the window itself, never with `window.self`: `self` is
 * [Replaceable], so page script that ran first could set it to anything and move a sub-frame into the top frame's role (or
 * the reverse). Shared by the full bundle (which skips everything but obscuring in a sub-frame) and the sub-frame script.
 */
export function isTopFrame(
  win: { top?: unknown } | undefined,
  onError?: (error: unknown) => void,
): boolean {
  try {
    return win?.top === undefined || win.top === win;
  } catch (error) {
    neverThrow(() => onError?.(error), undefined);
    return true;
  }
}
