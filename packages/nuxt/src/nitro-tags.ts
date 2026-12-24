import { ArrayIsArray } from '@bugsee/util';

// Which Nitro `error` hook reports the application (or Nitro) RECOVERED from (#689). Runtime-portable (shared by the node and edge hooks).
//
// Nitro funnels every `captureError` through that one hook, whatever its source, and its tags differ by version (Nitro 2: h3's `onError`
// is `['request']`; Nitro 3: the same error carries NO tags, exactly like an app's own `event.captureError()`). The SDK cannot tell an
// app's own call from a framework one, so the rule is inverted: UNHANDLED unless the tags name a source known to be recovered from:
//   - `'cache'`: Nitro logs a cache read/write failure and the request carries on;
//   - `'async-data'`: Nuxt surfaces it to the app through `asyncData.error` (`['ssr', 'async-data']`).
// Everything else is unhandled: `request` / `response` (h3's request error answered with Nitro's own error page, or a failing hook),
// `ssr` (+ `streaming` / `error-page`: Nuxt's own render failure and error page), `plugin`, `unhandledRejection`, `uncaughtException`,
// and a report with no tags at all.

const RECOVERED_TAGS: ReadonlySet<string> = new Set(['cache', 'async-data']);

/** Whether a Nitro error-hook report (its `context`) comes from a source that was recovered from. Never throws; unreadable means not recovered. */
export function isRecoveredNitroError(context: unknown): boolean {
  try {
    const tags = (context as { tags?: unknown } | null | undefined)?.tags;
    return (
      ArrayIsArray(tags) && tags.some((tag) => typeof tag === 'string' && RECOVERED_TAGS.has(tag))
    );
  } catch {
    return false; // a hostile context or tag list (a revoked Proxy): nothing proves recovery
  }
}
