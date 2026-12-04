import {
  buildCrashJson,
  type CrashJson,
  type DetectionProvider,
  DetectionProviderBase,
  describeThrown,
  formatStack,
  isErrorLike,
  neverThrow,
  parseV8Stack,
  plainRejectionValue,
  rejectionLabel,
  stackOf,
  stringField,
  unlocatedRejectionLine,
  withSuppressed,
} from '@bugsee/core';
import { BugseeOption } from '@bugsee/protocol';

// Edge crash/error detection. On edge there is no reliable global
// `error` / `process.on('uncaughtException')`, but Cloudflare (with nodejs_compat) and Vercel Edge DO expose
// `addEventListener('unhandledrejection')` — the safety net for FLOATING-promise rejections the fetch-handler
// wrapper's try/catch misses. Reports them as an error (mechanism 'unhandledrejection') with a V8-parsed stack
// (parseV8Stack — the edge runtimes are V8). Self-skips where the global event target is absent (non-edge).
// DELIVERY: a rejection that fires DURING a request is flushed by that request's wrapper waitUntil; a rejection
// AFTER the response is best-effort (no waitUntil → flushed by the next request, or lost on isolate freeze).

/** The minimal global event surface this provider needs — the worker `globalThis` satisfies it on Vercel Edge
 *  / Cloudflare (nodejs_compat). Absent (a non-edge runtime) → the provider self-skips. */
export interface EdgeGlobalEvents {
  addEventListener?: (type: string, listener: (event: unknown) => void) => void;
  removeEventListener?: (type: string, listener: (event: unknown) => void) => void;
}

// Describe a rejection reason: summary from the message (or the error name), + a path-formatted V8 stack.
function describeErrorBase(value: unknown): { summary: string; description?: string } {
  if (isErrorLike(value)) {
    const summary = stringField(value, 'message') || stringField(value, 'name');
    const stack = stackOf(value);
    return stack !== undefined
      ? { summary, description: formatStack(parseV8Stack(stack)) }
      : { summary };
  }
  return { summary: describeThrown(value) };
}

/** The description of a thrown value, plus the members of an `AggregateError` (`Promise.any`) as `Suppressed:` lines. */
function describeError(value: unknown): { summary: string; description?: string } {
  const base = describeErrorBase(value);
  const description = withSuppressed(base.description, value);
  return description === undefined
    ? { summary: base.summary }
    : { summary: base.summary, description };
}

/** Structured crash.json (SC3) from a rejection reason — `handled: false`. Always yields a crash.json (a non-Error gets a marker frame). Edge is
 *  V8, so the default parseV8Stack parses the stack. */
function crashOf(value: unknown): CrashJson | undefined {
  return buildCrashJson(value, { parseStack: parseV8Stack, handled: false });
}

class EdgeUnhandledRejectionProvider extends DetectionProviderBase {
  readonly name = 'edge-unhandled-rejection';
  readonly controllingOption = BugseeOption.DetectCrash;
  readonly #target: EdgeGlobalEvents;
  // Contained at the listener: the event is platform-supplied and `reason` is whatever the app rejected with (a throwing getter included).
  readonly #handler = (event: unknown): void => {
    neverThrow(() => this.#onDetected(event));
  };

  constructor(target: EdgeGlobalEvents) {
    super();
    this.#target = target;
  }

  protected onStart(): void {
    if (typeof this.#target.addEventListener === 'function') {
      this.#target.addEventListener('unhandledrejection', this.#handler);
    }
  }

  protected override onStop(): void {
    if (typeof this.#target.removeEventListener === 'function') {
      this.#target.removeEventListener('unhandledrejection', this.#handler);
    }
  }

  #onDetected(event: unknown): void {
    const raw = (event as { reason?: unknown } | null | undefined)?.reason;
    const reason = plainRejectionValue(raw);
    const described = describeError(reason);
    const { summary } = described;
    // Nothing located it: say what it was, and label the structure of the reason (searchable; no built-in list of noisy sources).
    const description = described.description ?? unlocatedRejectionLine(reason);
    const label = rejectionLabel(raw); // none for an Error: it carries its own stack
    const crash = crashOf(reason);
    this.handleReportingRequest(
      this.createErrorReport({
        mechanism: 'unhandledrejection',
        summary,
        description,
        ...(crash !== undefined ? { crash } : {}),
        ...(label !== undefined ? { labels: [label] } : {}),
      }),
    );
  }
}

/** Detect a global `unhandledrejection` and report it as an error. Default target: the worker `globalThis`. */
export function createEdgeUnhandledRejectionProvider(
  target: EdgeGlobalEvents = globalThis as EdgeGlobalEvents,
): DetectionProvider {
  return new EdgeUnhandledRejectionProvider(target);
}
