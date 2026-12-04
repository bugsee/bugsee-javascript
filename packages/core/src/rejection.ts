// An `unhandledrejection` whose reason is an EVENT (`reject(imgErrorEvent)`, a WebSocket `onerror` passed straight to `reject`, a
// browser extension wrapping the real reason in a CustomEvent). `JSON.stringify` of an Event is `{"isTrusted":true}`, so every one of
// them used to look the same, with no stack. Runtime-portable: the tag is the engine's own, so it works for any realm and any runtime
// that has Events (browsers, workers, Node, Bun, edge).
import { readField, stringField } from './error-like';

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
 */
export function rejectionOf(
  reason: unknown,
  unwrapped = false,
): { value: unknown; errorEvent?: ErrorEventLike } {
  const kind = eventKind(reason);
  if (kind === undefined) return { value: reason };
  if (kind === 'ErrorEvent') {
    const filename = readField(reason, 'filename');
    const located =
      readField(reason, 'error') != null || (typeof filename === 'string' && filename !== '');
    return located
      ? { value: reason, errorEvent: reason as ErrorEventLike }
      : { value: { name: kind, message: stringField(reason, 'message') } };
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
  return { value: { name: kind, message: parts.filter((part) => part !== '').join(' ') } };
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
