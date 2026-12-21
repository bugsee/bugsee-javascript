import { MathRound, NumberIsFinite } from '@bugsee/util';

// The free diagnostic fields of a PerformanceResourceTiming entry (#496), as span attributes. Shared by the
// `resource.*` page-load spans and the `http.client` spans (matched to their entry by resource-server-timing).
// Every field is optional on the entry (engine support differs) and read defensively: an absent, empty or
// wrong-typed value is OMITTED, never sent as '' or as 0-meaning-unknown.

/** The slice of PerformanceResourceTiming read here. */
export interface ResourceFieldsEntry {
  readonly startTime: number;
  readonly nextHopProtocol?: unknown;
  readonly deliveryType?: unknown;
  readonly renderBlockingStatus?: unknown;
  readonly firstInterimResponseStart?: unknown;
  readonly finalResponseHeadersStart?: unknown;
  readonly contentEncoding?: unknown;
}

// ALPN ids: `h3` (+ draft `h3-29`…) / `h2` / `h2c` are HTTP; `http/1.1` etc. spell the version themselves.
const ALPN_HTTP = /^h(\d)(?:c|-\d+)?$/;
const NAME_VERSION = /^([a-z][a-z0-9]{0,15})\/(\d{1,2}(?:\.\d{1,2})?)$/;
const TOKEN = /^[a-z0-9][a-z0-9 ,.+-]{0,63}$/;
const RENDER_BLOCKING = new Set(['blocking', 'non-blocking']);

/** `nextHopProtocol` → OTel `network.protocol.name` / `.version` (`h2` → http / 2); undefined when unrecognised. */
function parseProtocol(raw: unknown): { name: string; version: string } | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim().toLowerCase();
  const alpn = ALPN_HTTP.exec(value);
  if (alpn !== null) return { name: 'http', version: alpn[1] as string };
  const nv = NAME_VERSION.exec(value);
  if (nv !== null) return { name: nv[1] as string, version: nv[2] as string };
  return undefined;
}

function token(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim().toLowerCase();
  return TOKEN.test(value) ? value : undefined;
}

/** Whole ms between the entry's `startTime` (before any redirect; earlier than `requestStart`) and a later milestone; undefined when 0 (no interim response, or hidden cross-origin), before the start, or not a number. */
function offsetMs(milestone: unknown, startTime: number): number | undefined {
  if (typeof milestone !== 'number' || !NumberIsFinite(milestone) || milestone <= 0)
    return undefined;
  if (!NumberIsFinite(startTime) || milestone < startTime) return undefined; // NumberIsFinite is false for non-numbers
  return MathRound(milestone - startTime);
}

export function resourceTimingFields(entry: ResourceFieldsEntry): Record<string, string | number> {
  const attrs: Record<string, string | number> = {};
  const protocol = parseProtocol(entry.nextHopProtocol);
  if (protocol !== undefined) {
    attrs['network.protocol.name'] = protocol.name;
    attrs['network.protocol.version'] = protocol.version;
  }
  const delivery = token(entry.deliveryType);
  if (delivery !== undefined) attrs['resource.delivery_type'] = delivery;
  const blocking = token(entry.renderBlockingStatus);
  if (blocking !== undefined && RENDER_BLOCKING.has(blocking)) {
    attrs['resource.render_blocking_status'] = blocking;
  }
  const interim = offsetMs(entry.firstInterimResponseStart, entry.startTime);
  if (interim !== undefined) attrs['resource.first_interim_response_ms'] = interim;
  const finalHeaders = offsetMs(entry.finalResponseHeadersStart, entry.startTime);
  if (finalHeaders !== undefined) attrs['resource.final_response_headers_ms'] = finalHeaders;
  const encoding = token(entry.contentEncoding);
  if (encoding !== undefined) attrs['resource.content_encoding'] = encoding;
  return attrs;
}
