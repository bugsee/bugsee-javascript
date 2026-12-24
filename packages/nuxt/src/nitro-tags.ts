import { ArrayIsArray } from '@bugsee/util';

// Which Nitro `error` hook reports are errors NOBODY recovered from (#689). Runtime-portable (shared by the node and edge hooks).
//
// Nitro funnels every `captureError` through that one hook, whatever its source (nitropack `runtime/internal/app.mjs`, `cache.mjs`, `utils.mjs`; Nuxt's `renderer/error-page.js`):
//   - `['request']` / `['request', 'response']`: h3's `onError` (the request failed and Nitro answers with its own error page), or a failing
//     `request` / `beforeResponse` / `afterResponse` hook;
//   - `['unhandledRejection']` / `['uncaughtException']`: process-level errors nobody handled;
//   - `['ssr', ...]` (+ `'streaming'` / `'error-page'`): Nuxt's own render failure, answered with Nuxt's error page (inline error rendering,
//     always on with Nitro 3), EXCEPT `['ssr', 'async-data']`: surfaced to the app through `asyncData.error`, so the app deals with it;
//   - `['cache']`, `['plugin']`: Nitro logs and carries on;
//   - none: the APPLICATION called `event.captureError()` / `nitroApp.captureError()` itself, having caught the error.
// The request, process-level and ssr (but not async-data) groups are unhandled. The rest keep the handled default.

const UNRECOVERED_TAGS: ReadonlySet<string> = new Set([
  'request',
  'unhandledRejection',
  'uncaughtException',
]);

/** Whether a Nitro error-hook report (its `context`) carries a tag that marks it as an error nothing recovered from. Never throws. */
export function isUnrecoveredNitroError(context: unknown): boolean {
  try {
    const tags = (context as { tags?: unknown } | null | undefined)?.tags;
    if (!ArrayIsArray(tags)) return false;
    if (tags.some((tag) => typeof tag === 'string' && UNRECOVERED_TAGS.has(tag))) return true;
    return tags.includes('ssr') && !tags.includes('async-data');
  } catch {
    return false; // a hostile context or tag list (a revoked Proxy): unknown provenance keeps the handled default
  }
}
