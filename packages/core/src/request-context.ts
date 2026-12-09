import { serviceToken } from '@bugsee/service';
import type { AttributeValue } from '@bugsee/types';

// A transient, per-request execution context. It is born when
// a request / unit of work begins, isolated across concurrent work by a runtime binding (the Node
// AsyncLocalStorage store), and discarded when it ends. It carries (a) the identity to MERGE into any
// report produced WITHIN it (user / attributes, over the global Environment) and (b) the correlation ids
// STAMPED onto every capture entry recorded within it (contextId always, the trace ids when a trace is
// active), so the full recording can later be focused on this one request ("correlation, not isolation").
//
// Portable: no runtime APIs here. Runtime bindings (@bugsee/node) + adapters (@bugsee/express) create and
// populate it; @bugsee/core only READS the active one through a ContextProvider.

export interface RequestContext {
  /** Stable id for this context; stamped onto every capture entry recorded within it, and onto the report. */
  readonly contextId: string;
  /**
   * Tenant key for capture-store partitioning. Unlike `contextId` (per-invocation) this identifies the
   * TENANT, so a rolling window stays per-tenant: on Cloudflare it is the Durable Object id.
   *
   * Routing-only — it is passed out-of-band to the store and never written onto the wire payload. Absent on
   * single-tenant runtimes, where partitioning is a no-op and behaviour is unchanged.
   */
  readonly owner?: string;
  /** End-user identity for reports produced in this context (wire `email`); overrides the global user. */
  user?: string;
  /** Custom attributes merged into reports produced in this context (over the global attributes). */
  attributes?: Record<string, AttributeValue>;
  /** The active W3C trace when a transaction is in flight; stamped onto capture entries for correlation.
   * `sampled` is the trace's sampling decision — used for the outbound `traceparent` flags. */
  trace?: { readonly traceId: string; readonly spanId: string; readonly sampled: boolean };
}

/** A request context's correlation ids as plain values: what could not be read, or is of the wrong type, is absent. */
export interface RequestContextIds {
  contextId?: string;
  trace?: { readonly traceId: string; readonly spanId: string; readonly sampled: boolean };
}

/** A request context as a report reads it, at submit: plain values only, a field that could not be read or was wrong left out. */
export interface RequestContextSnapshot extends RequestContextIds {
  /** The tenant key the report's capture is drained for (routing only, never on the wire). */
  owner?: string;
  user?: string;
  attributes?: Record<string, AttributeValue>;
}

/**
 * The string field `name` of a request context, read ONCE and guarded (round 20): the context is the application's object, and an
 * accessor that throws, a revoked Proxy or a value of the wrong type lost the report it was read for. Reads through the prototype with
 * the context as receiver (a class getter works). `undefined` when absent, unreadable or not a string; the latter two are told. Never throws.
 */
export function readContextString(
  context: unknown,
  name: string,
  told?: (text: string) => void,
): string | undefined {
  if (context == null) return undefined;
  let value: unknown;
  try {
    value = (context as Record<string, unknown>)[name];
  } catch {
    told?.(`Request context ${name} cannot be read: not sent`);
    return undefined;
  }
  if (value === undefined || typeof value === 'string') return value;
  told?.(`Request context ${name} is not a string: not sent`);
  return undefined;
}

/** The context's trace as a plain copy: absent (or null) is none; one that cannot be read, or whose ids are not strings, is told. */
function readContextTrace(
  context: object,
  told: ((text: string) => void) | undefined,
): RequestContextIds['trace'] {
  let traceId: unknown;
  let spanId: unknown;
  let sampled: unknown;
  try {
    const trace = (context as { trace?: unknown }).trace;
    if (trace == null) return undefined;
    if (typeof trace === 'object' || typeof trace === 'function') {
      ({ traceId, spanId, sampled } = trace as Record<string, unknown>);
    }
  } catch {
    told?.('Request context trace cannot be read: not sent');
    return undefined;
  }
  if (typeof traceId !== 'string' || typeof spanId !== 'string') {
    told?.('Request context trace is not { traceId, spanId } strings: not sent');
    return undefined;
  }
  // The W3C rule (round 21): what is not a trace id pair failed the collector's schema in request.json.
  const trace = w3cId(traceId, 32);
  const span = w3cId(spanId, 16);
  if (trace === undefined || span === undefined) {
    told?.(
      'Request context trace is not a W3C trace (32 and 16 hex digits, not all zero): not sent',
    );
    return undefined;
  }
  return { traceId: trace, spanId: span, sampled: sampled === true };
}

/**
 * @internal The ONE W3C trace-context id rule (request.json, `traceparent` propagation, the SSR `<meta name="traceparent">`): `value` as
 * a trace id (`length` 32) or span id (16) of lower-case hex, not all zeros. An upper- or mixed-case id is the same id, lower-cased
 * (W3C: receivers accept either case); anything else is `undefined`. The length is checked first, so a huge string is never folded.
 */
export function w3cId(value: unknown, length: 16 | 32): string | undefined {
  if (typeof value !== 'string' || value.length !== length) return undefined;
  const id = value.toLowerCase();
  return /^[0-9a-f]+$/.test(id) && /[^0]/.test(id) ? id : undefined;
}

/** The longest `contextId` read from a request context; a longer one is not an id, and is left out (round 21). */
export const MAX_CONTEXT_ID_LENGTH = 1024;

/**
 * The correlation ids of a request context (its `contextId` and active trace), each field read ONCE and guarded into a plain object
 * (round 20: a throwing accessor or a revoked trace lost the report, and a `contextId` that is not a string failed the collector's schema).
 * `undefined` when there is no context; a context that is not an object is told and read as none. Never throws.
 */
export function readContextIds(
  context: unknown,
  told?: (text: string) => void,
): RequestContextIds | undefined {
  if (context == null) return undefined;
  if (typeof context !== 'object' && typeof context !== 'function') {
    told?.('Request context is not an object: not sent');
    return undefined;
  }
  let contextId = readContextString(context, 'contextId', told);
  if (contextId !== undefined && contextId.length > MAX_CONTEXT_ID_LENGTH) {
    told?.(
      `Request context contextId is longer than ${MAX_CONTEXT_ID_LENGTH} characters: not sent`,
    );
    contextId = undefined;
  }
  const trace = readContextTrace(context, told);
  return {
    ...(contextId !== undefined ? { contextId } : {}),
    ...(trace !== undefined ? { trace } : {}),
  };
}

/** Reads the active RequestContext for the current execution, or `undefined` when none is open. */
export interface ContextProvider {
  getCurrent(): RequestContext | undefined;
}

/**
 * DI token for the optional ContextProvider. A runtime binding (the Node ALS store) registers it when
 * present; it is absent by default, so the capture aggregator's stamping and report assembly's merge are
 * no-ops and the SDK's behavior is byte-identical to today's for non-adapter users.
 */
export const ContextProviderToken = serviceToken<ContextProvider>('context-provider');
