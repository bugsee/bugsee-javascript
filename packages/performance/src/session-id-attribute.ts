import type { TransactionWire } from './span';

/** The OTel (development) attribute name for the capture session; the name the Android SDK writes. */
export const SESSION_ID_KEY = 'session.id';

const withSessionId = (
  attributes: Record<string, unknown> | undefined,
  sessionId: string,
): Record<string, unknown> => ({ ...attributes, [SESSION_ID_KEY]: sessionId });

/**
 * Stamp `session.id` on the transaction root and every child span. The attribute is SDK-owned, like a
 * resource attribute: a value an app or a consumed OpenTelemetry span already put under this key is
 * replaced (the default sanitizer would have turned it into `<redacted>` anyway), so the correlation
 * key is always Bugsee's. Returns the same object when every attribute already holds this id.
 */
export function stampSessionIdOnWire(wire: TransactionWire, sessionId: string): TransactionWire {
  const rootDone = wire.attributes?.[SESSION_ID_KEY] === sessionId;
  let spansChanged = false;
  const spans = wire.spans.map((span) => {
    if (span.attributes?.[SESSION_ID_KEY] === sessionId) return span;
    spansChanged = true;
    return { ...span, attributes: withSessionId(span.attributes, sessionId) };
  });
  if (rootDone && !spansChanged) return wire;
  return {
    ...wire,
    ...(rootDone ? {} : { attributes: withSessionId(wire.attributes, sessionId) }),
    ...(spansChanged ? { spans } : {}),
  };
}
