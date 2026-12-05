// An `unhandledrejection` whose reason is an EVENT (`reject(imgErrorEvent)`, a WebSocket `onerror` passed straight to `reject`, a
// browser extension wrapping the real reason in a CustomEvent). `JSON.stringify` of an Event is `{"isTrusted":true}`, so every one of
// them used to look the same, with no stack. Runtime-portable: the tag is the engine's own, so it works for any realm and any runtime
// that has Events (browsers, workers, Node, Bun, edge).
import type { CrashJson } from './crash';
import { isErrorLike, readField, stringField } from './error-like';

/** The structural slice of a DOM `ErrorEvent` that is read here (core carries no DOM typings). */
export interface ErrorEventLike {
  error?: unknown;
  message?: unknown;
  filename?: unknown;
  lineno?: unknown;
  colno?: unknown;
}

/** `Event`, `ErrorEvent`, `ProgressEvent`, `CustomEvent`… by the engine's own tag (any realm); undefined for anything else. */
export function eventKind(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  try {
    return /^\[object (\w*Event)\]$/.exec(Object.prototype.toString.call(value))?.[1];
  } catch {
    return undefined;
  }
}

/**
 * What a rejection `reason` that is an Event stands for.
 * - An `ErrorEvent` that has a thrown `.error` or a `filename` is returned as `errorEvent` for the caller to report as an error event
 *   (the thrown value, else `filename:lineno:colno`). A BARE one has neither: it is described by its message, and is not "cross-origin".
 * - A `CustomEvent` whose `detail.reason` holds the real reason (browser extensions wrap a rejection this way) is unwrapped ONCE.
 * - Any other Event is described by class, type and target TAG, never the target's URL (it can carry credentials).
 *
 * `reason` is the value the rejection actually carried once any wrapper is removed (the CustomEvent's inner reason), for a caller that
 * classifies the STRUCTURE of the reason (`rejectionLabel`): `value` for an Event is a description, not the thing itself.
 */
export function rejectionOf(
  reason: unknown,
  unwrapped = false,
): { value: unknown; errorEvent?: ErrorEventLike; reason: unknown } {
  const kind = eventKind(reason);
  if (kind === undefined) return { value: reason, reason };
  if (kind === 'ErrorEvent') {
    const filename = readField(reason, 'filename');
    const located =
      readField(reason, 'error') != null || (typeof filename === 'string' && filename !== '');
    return located
      ? { value: reason, errorEvent: reason as ErrorEventLike, reason }
      : { value: { name: kind, message: stringField(reason, 'message') }, reason };
  }
  const detail = kind === 'CustomEvent' && !unwrapped ? readField(reason, 'detail') : undefined;
  const inner =
    typeof detail === 'object' && detail !== null ? readField(detail, 'reason') : undefined;
  if (inner !== undefined) return rejectionOf(inner, true);
  const type = readField(reason, 'type');
  const tagName = readField(readField(reason, 'target'), 'tagName');
  const parts = [
    typeof type === 'string' ? type : '',
    typeof tagName === 'string' && tagName !== '' ? `on <${tagName.toLowerCase()}>` : '',
  ];
  return { value: { name: kind, message: parts.filter((part) => part !== '').join(' ') }, reason };
}

/**
 * The value to report for a rejection reason on a runtime with no DOM-style location handling (Node, Bun, edge): an ErrorEvent's thrown
 * error when it has one, else the described Event, else the reason itself.
 */
export function plainRejectionValue(reason: unknown): unknown {
  const { value, errorEvent } = rejectionOf(reason);
  if (errorEvent === undefined) return value;
  const error = readField(errorEvent, 'error');
  return error != null
    ? error
    : { name: 'ErrorEvent', message: stringField(errorEvent, 'message') };
}

/**
 * A STRUCTURAL label for a rejection whose reason says nothing about where it came from (a string, a number, a plain object, an
 * Event): `rejection.reason:<kind>`. Searchable and filterable like any label, with no built-in list of known-noisy sources: whoever
 * wants such reports out writes their own `ignoreErrors` rule. A real Error (any realm) needs none: it carries its own stack.
 */
export function rejectionLabel(reason: unknown): string | undefined {
  return isErrorLike(reason) ? undefined : `rejection.reason:${kindOf(reason)}`;
}

const kindOf = (value: unknown): string =>
  eventKind(value) !== undefined ? 'event' : value === null ? 'null' : typeof value;

/**
 * The one line a report carries for a rejection that nothing located: what kind of value it was, and that the code which rejected it
 * cannot be named. The platform tiers add what else they know (the page, the request) below it.
 */
export function unlocatedRejectionLine(value: unknown): string {
  const what = isErrorLike(value)
    ? 'an error that carries no stack or source location'
    : `a value of type ${kindOf(value)} (no stack, no source location)`;
  return `Rejected with ${what}: the code that rejected it cannot be named.`;
}

const MAX_CALL_FRAMES = 10;

/**
 * `Rejected at:` lines from the call-site frames (`origin: 'call'`) the async-origin recorder attached to a stackless reason, or
 * `undefined` when there are none. A located rejection must not also claim that the code which rejected it cannot be named.
 */
export function rejectedAtDescription(crash: CrashJson | undefined): string | undefined {
  const calledAt = (crash?.exception.frames ?? []).filter((frame) => frame.origin === 'call');
  if (calledAt.length === 0) return undefined;
  return `Rejected at:\n${calledAt
    .slice(0, MAX_CALL_FRAMES)
    .map((frame) => `    ${frame.trace}`)
    .join('\n')}`;
}
