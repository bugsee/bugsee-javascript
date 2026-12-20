import { ArrayIsArray } from '@bugsee/util';

// `PerformanceNavigationTiming.notRestoredReasons` (Chromium 125+): why a back/forward navigation was NOT served from
// the bfcache. The browser's tree carries, per frame, `src` / `id` / `name` / `url` (page and iframe addresses and
// identifiers) beside the `blocked` flag, the `reasons` list and the child frames. The wire shape is a WHITELIST
// rebuild, so no address, id or name can ever reach a report: only the boolean, the reason tokens and the child tree.

/** The sanitized wire shape (the `notRestoredReasons` param of `page_restored`). */
export interface NotRestoredReasonsWire {
  blocked: boolean;
  reasons: string[];
  children?: NotRestoredReasonsWire[];
}

/** Bounds: reasons are short enumerated tokens, and a hostile or pathological tree must not bloat an event. */
const MAX_DEPTH = 4;
const MAX_NODES = 50;
const MAX_REASONS = 20;
const MAX_REASON_LENGTH = 64;

/**
 * The sanitized tree for a raw `notRestoredReasons` value, or undefined when it is not an object (a successful
 * restore and engines without the API give null / undefined). Never throws on a hostile shape.
 */
export function sanitizeNotRestoredReasons(raw: unknown): NotRestoredReasonsWire | undefined {
  const budget = { nodes: MAX_NODES };
  return node(raw, 0, budget);
}

function node(
  raw: unknown,
  depth: number,
  budget: { nodes: number },
): NotRestoredReasonsWire | undefined {
  if (typeof raw !== 'object' || raw === null || budget.nodes <= 0) return undefined;
  budget.nodes--;
  const source = raw as { blocked?: unknown; reasons?: unknown; children?: unknown };
  const reasons: string[] = [];
  if (ArrayIsArray(source.reasons)) {
    for (const entry of source.reasons.slice(0, MAX_REASONS)) {
      // Each entry is `{reason: string}`; anything else is dropped.
      const reason = (entry as { reason?: unknown } | null)?.reason;
      if (typeof reason === 'string') reasons.push(reason.slice(0, MAX_REASON_LENGTH));
    }
  }
  const out: NotRestoredReasonsWire = { blocked: source.blocked === true, reasons };
  if (depth < MAX_DEPTH && ArrayIsArray(source.children)) {
    const children: NotRestoredReasonsWire[] = [];
    for (const child of source.children.slice(0, MAX_NODES)) {
      const sanitized = node(child, depth + 1, budget);
      if (sanitized !== undefined) children.push(sanitized);
    }
    if (children.length > 0) out.children = children;
  }
  return out;
}
