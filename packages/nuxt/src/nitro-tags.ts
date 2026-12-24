import { ArrayIsArray } from '@bugsee/util';

// Which Nitro `error` hook reports are errors NOBODY recovered from (#689). Runtime-portable (shared by the node and edge hooks).
//
// Nitro funnels every `captureError` through that one hook, whatever its source (nitropack `runtime/internal/app.mjs`, `cache.mjs`, `utils.mjs`):
//   - `['request']` / `['request', 'response']`: h3's `onError` (the request failed and Nitro answers with its own error page), or a failing
//     `request` / `beforeResponse` / `afterResponse` hook;
//   - `['unhandledRejection']` / `['uncaughtException']`: process-level errors nobody handled;
//   - `['cache']`, `['plugin']`: Nitro logs and carries on;
//   - none: the APPLICATION called `event.captureError()` / `nitroApp.captureError()` itself, having caught the error.
// Only the first two groups are unhandled. The rest keep the handled default.

const UNRECOVERED_TAGS: ReadonlySet<string> = new Set([
  'request',
  'unhandledRejection',
  'uncaughtException',
]);

/** Whether a Nitro error-hook report (its `context`) carries a tag that marks it as an error nothing recovered from. Never throws. */
export function isUnrecoveredNitroError(context: unknown): boolean {
  try {
    const tags = (context as { tags?: unknown } | null | undefined)?.tags;
    return (
      ArrayIsArray(tags) && tags.some((tag) => typeof tag === 'string' && UNRECOVERED_TAGS.has(tag))
    );
  } catch {
    return false; // a hostile context or tag list (a revoked Proxy): unknown provenance keeps the handled default
  }
}
