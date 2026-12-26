import {
  type CaptureProvider,
  CaptureProviderBase,
  type EventSubscribable,
  getFilters,
  type OptionsContainer,
  runFilter,
} from '@bugsee/core';
import {
  BugseeOption,
  contentTypeOf,
  gateNetworkBody,
  type NetworkEvent,
  type NetworkStage,
  sanitizeBody,
  sanitizeErrorMessage,
  sanitizeHeaders,
  sanitizeUrl,
} from '@bugsee/protocol';
import { MathMax, NumberIsFinite, ObjectFreeze } from '@bugsee/util';

import { absolutizeUrl } from './absolutize-url';
import { sanitizeServerText } from './server-text';

// Runtime-agnostic network capture CONSUMER: subscribes to one or more network SOURCES
// (the fetch interceptor, and later xhr/ws/webtransport/sse) and routes every NetworkEvent — at any
// stage — to the aggregator as a `network` entry. ONE provider serves all transports because they all
// emit the same NetworkEvent shape; only the sources vary. Subscribing drives each source's
// subscriber-presence activation (the interceptor installs its hook while the provider is started).

/** A network source — any emitter exposing NetworkStage channels (e.g. the fetch interceptor). */
export type NetworkSource = EventSubscribable<Record<NetworkStage, NetworkEvent>>;

// Per-event default PII redaction: redact the URL (sensitive query/fragment params
// and any `user:pass@` credential), the sensitive request/response headers, and the captured body by
// Content-Type (JSON key denylist, else form/colon key redaction plus a shape pass). Non-mutating (the hub
// event other subscribers see stays raw); returns the same event when there is nothing to redact.
//
// The URL is handled FIRST and OUTSIDE the `custom` guard: ws/sse/webtransport events carry no headers or
// body, so an early return on `custom === undefined` would ship `wss://…?token=…` verbatim. This provider
// is the single redaction point for every transport — including node:http, which folds in through
// `installNetworkCapture({ additionalSources })` — so a URL not scrubbed here is not scrubbed anywhere.
/** Optional free text: sanitized when present, passed through untouched (and identity-preserving) when not,
 *  so the unchanged-checks below still short-circuit on an event that carried none of these fields. */
const sanitizeText = (value: string | undefined): string | undefined =>
  typeof value === 'string' ? sanitizeServerText(value) : value;

// Make the captured URL absolute (protocol + host + port) — the single point that covers every
// mechanism, since they all funnel through this provider. Applied to the RAW event, BEFORE the
// filter/sanitizer XOR below, for two reasons:
//
//  - it is NORMALIZATION, not redaction, so it must also happen on the two branches that skip
//    `sanitize()` (default sanitizer disabled, and a user network filter superseding it) — a user filter
//    additionally gets to see the real origin, which origin-based allow/deny rules need;
//  - it strictly WIDENS what `sanitizeUrl` can redact. That sanitizer locates the path as "the first `/`
//    at or after the authority", so on a schemeless path-relative target (`products;api_key=…/list`) the
//    path window opens AFTER the matrix parameter and the secret escapes the scan entirely. With a real
//    authority in front of it the window starts where the path starts, and the secret is redacted.
//
// Non-mutating, and identity-preserving when nothing changes — matching its siblings `#gateBody` and
// `sanitize`, which both early-return their input. It is an ALLOCATION guard, not a behavioural one
// (the capture store does not preserve object identity, so no test can observe it): on a server every
// captured request already carries its url verbatim, and an unconditional clone would copy every
// network event forever for no result. `typeof` guarded like its siblings: a producer emitting a non-string url must not throw
// here, because the emitter would swallow it and the whole entry would vanish.
const absolutize = (event: NetworkEvent): NetworkEvent => {
  if (typeof event.url !== 'string') {
    return event;
  }
  const url = absolutizeUrl(event.url);
  return url === event.url ? event : { ...event, url };
};

const sanitize = (event: NetworkEvent): NetworkEvent => {
  // Guarded like its three siblings (`customError`, `custom.body`, `custom.error`). `url` was the one
  // field with no `typeof` check, so a producer emitting a non-string would throw here and the emitter
  // would silently delete the entry. No producer does today — every interceptor coerces — but discovering
  // that through a vanished report is the wrong way to find out.
  const url = typeof event.url === 'string' ? sanitizeUrl(event.url) : event.url;
  // The three free-text fields the SERVER fills in. `statusText` is the HTTP reason phrase, `reason` is the
  // WebSocket/WebTransport close reason (`close(4001, 'invalid token …')` is idiomatic), `channel` is the
  // SSE event name. All three were copied through untouched — under a comment calling this the single
  // redaction point for every transport — because the field list was written from the fields that HAD
  // secrets in the review that prompted it, not from the event shape.
  const statusText = sanitizeText(event.statusText);
  const reason = sanitizeText(event.reason);
  const channel = sanitizeText(event.channel);
  // The failure message quotes the URL back on most transports, so redacting `url` alone leaves the same
  // secret one field over — proven by the privacy e2e with the url fix already in place.
  const customError =
    typeof event.customError === 'string'
      ? sanitizeServerText(event.customError)
      : event.customError;
  const topUnchanged =
    url === event.url &&
    customError === event.customError &&
    statusText === event.statusText &&
    reason === event.reason &&
    channel === event.channel;
  const custom = event.custom;
  if (custom === undefined) {
    return topUnchanged ? event : { ...event, url, customError, statusText, reason, channel };
  }
  const headers = custom.headers === undefined ? custom.headers : sanitizeHeaders(custom.headers);
  // The content type is read off the SANITIZED headers, whose values are coerced to strings. Reading it
  // off `custom.headers` meant a `Content-Type: 42` reached `sanitizeBody` as a number and threw on
  // `.toLowerCase()` — the emitter swallowed it and the entire entry vanished. That is precisely the
  // failure the header coercion was added to eliminate, re-entered one line later by the raw accessor.
  const body =
    typeof custom.body === 'string'
      ? sanitizeBody(custom.body, contentTypeOf(headers))
      : custom.body;
  const error = typeof custom.error === 'string' ? sanitizeServerText(custom.error) : custom.error;
  if (
    topUnchanged &&
    headers === custom.headers &&
    body === custom.body &&
    error === custom.error
  ) {
    return event;
  }
  return {
    ...event,
    url,
    customError,
    statusText,
    reason,
    channel,
    custom: { ...custom, headers, body, error },
  };
};

/**
 * The built-in network redaction, as an object (Android `Bugsee.getDefaultNetworkSanitizer()`).
 *
 * Installing a network filter REPLACES the default sanitizer, so a filter that only drops or tweaks events
 * silently ships URLs, headers and bodies unredacted. Call `sanitize` from inside the filter to keep the
 * default redaction and then add your own rules on top.
 */
export interface DefaultNetworkSanitizer {
  /** Redacts the URL, sensitive headers, body and error text of an event; returns a new event (or the same
   *  one when there is nothing to redact). Does not mutate its input. */
  sanitize(event: NetworkEvent): NetworkEvent;
  /** Redacts sensitive query/fragment parameters and `user:pass@` credentials in a URL. */
  sanitizeUrl(url: string): string;
  /** Redacts URLs and secrets quoted inside a free-text error message. */
  sanitizeErrorMessage(message: string): string;
}

// Frozen: the object is shared by every caller, so one caller replacing `sanitize` must not be able to
// switch redaction off (or tamper with it) for the whole process.
const DEFAULT_NETWORK_SANITIZER: DefaultNetworkSanitizer = ObjectFreeze({
  sanitize,
  sanitizeUrl,
  sanitizeErrorMessage,
});

/** The built-in network sanitizer, for composing with a custom `setNetworkEventFilter` filter. */
export function getDefaultNetworkSanitizer(): DefaultNetworkSanitizer {
  return DEFAULT_NETWORK_SANITIZER;
}

class NetworkCaptureProvider extends CaptureProviderBase {
  readonly name: string;
  readonly controllingOption = BugseeOption.CaptureNetwork;
  readonly #sources: readonly NetworkSource[];
  #offs: Array<() => void> = [];
  /** The latest sub-resource pair's `before` decision (its two rows go out back to back). */
  #resourcePair:
    | { id: string; kept: boolean; finish: number | undefined; start: number }
    | undefined;
  #pairOfComplete: { id: string; finish: number | undefined; start: number } | undefined;
  /** A throwing user filter on resource rows is reported once per session (every throw still drops the row): a page loads hundreds. */
  #resourceFilterErrorReported = false;
  #sanitizeDefault = true;
  #captureBodies = true;
  #maxBodyBytes = 20480;
  #captureBodyWithoutType = false;

  constructor(name: string, sources: readonly NetworkSource[]) {
    super();
    this.name = name;
    this.#sources = sources;
  }

  // Apply the body capture POLICY before redaction/filtering (Android applyBodyFilters order): the
  // master toggle strips any captured body (a config choice — no per-request reason); otherwise the
  // size + Content-Type gate may drop it with a `no_body_reason`. Non-mutating.
  #gateBody(event: NetworkEvent): NetworkEvent {
    if (!this.#captureBodies) {
      if (event.custom?.body == null) {
        return event;
      }
      return { ...event, custom: { ...event.custom, body: null } };
    }
    return gateNetworkBody(event, {
      maxBytes: this.#maxBodyBytes,
      captureWithoutType: this.#captureBodyWithoutType,
    });
  }

  protected onStart(options: OptionsContainer): void {
    this.#resourceFilterErrorReported = false; // a new session reports again
    // The built-in PII sanitizer is gated by its option (default on); a user network filter supersedes
    // it entirely (Android XOR rule — the exact same rule as Android's BugseeCaptureDataProviderNetwork:
    // installing a filter callback there ALSO fully replaces, rather than composes with, the SDK's own
    // redaction).
    //
    // ** THIS IS THE ONE SEAM WHERE INSTALLING A FILTER SILENTLY TURNS OFF PII SANITIZATION. **
    // `setNetworkEventFilter(fn)` does not layer `fn` on top of the default sanitizer — it REPLACES it.
    // From that call on, `fn` owns 100% of redaction for every network entry; nothing captured is
    // auto-scrubbed unless `fn` does it itself (see `sanitize()` above and `sanitizeUrl`/`sanitizeBody`/
    // `sanitizeHeaders` in @bugsee/protocol for what the default sanitizer does, so a filter author knows
    // what they've taken over). This is intentional, not a bug — Android is this SDK's binding API/
    // architecture parity target — but it is easy to miss, so it is called out here at the
    // one place that implements it, not just in a design doc.
    //
    // The body policy (master toggle, size limit, allow-without-type) is read once per launch and
    // applied to every event before the filter/sanitizer XOR.
    // FAIL CLOSED: redaction is off only for an explicit boolean `false`. `undefined`, null, 0 or a
    // string must not strip the PII redaction (the resolver already normalizes; this guards direct callers).
    this.#sanitizeDefault =
      options.get<unknown>(BugseeOption.CaptureNetworkDefaultSanitizer, true) !== false;
    this.#captureBodies = options.get(BugseeOption.CaptureNetworkBodies, true);
    this.#maxBodyBytes = options.get(BugseeOption.CaptureNetworkBodySizeLimit, 20480);
    this.#captureBodyWithoutType = options.get(BugseeOption.CaptureNetworkBodyWithoutType, false);
    this.#offs = this.#sources.map((source) =>
      source.onAny((_stage, raw) => {
        // Gate the body first (always), absolutize the URL next (always — see `absolutize`), then live
        // per-event redaction: a user network filter (from the carrier's client) REPLACES the default
        // sanitizer; otherwise apply the default sanitizer when enabled. A filter may DROP. The
        // filter/sanitizer both see the already body-gated, already absolutized event.
        //
        // VETO GRANULARITY is per-STAGE-ENTRY, not per-REQUEST, matching Android exactly: one HTTP
        // request/connection emits several independently-dispatched NetworkEvents sharing `id`/
        // `sequence` (`before`, `complete`, `error`, …), and `runFilter` below is called once per event,
        // with no id-based correlation across stages — Android's NetworkEventsProducer
        // (postBeforeEvent/postCompleteEvent) and BugseeCaptureDataProviderNetwork#filterEntry are the
        // same shape: each stage is filtered independently, and vetoing one stage does not suppress any
        // other stage of the same logical request. A filter that wants to veto a WHOLE request (e.g. by
        // URL) must recognize it on every stage it sees (matching by `event.id` if it wants to remember
        // "already vetoed this one") and return null from every stage's call, not just one.
        // EXCEPTION: the two rows of a sub-resource pair (`mechanism: 'resource'`, #831) are one unit (see below).
        const event = absolutize(this.#gateBody(raw));
        const filters = getFilters();
        // The two rows of a sub-resource pair (#831) live and die together (a native host drops a lone `complete`, and a lone
        // `before` has no finish to match): the `before` is filtered like any row, and its `complete` follows that decision.
        const isResource = event.mechanism === 'resource';
        const isCompleteOfPair = isResource && event.type === 'complete';
        if (isCompleteOfPair) {
          const pair = this.#resourcePair;
          this.#resourcePair = undefined;
          if (pair?.id !== event.id || !pair.kept) return;
          this.#pairOfComplete = pair;
        }
        // A veto of a pair's `complete` is not honoured (its `before` is already out): it is written, redacted.
        // The filter gets a COPY of a resource row: an edit in place must not change what the pair checks below compare against.
        let out = filters?.network
          ? runFilter(
              filters.network,
              isResource ? { ...event } : event,
              isResource
                ? (error) => {
                    if (this.#resourceFilterErrorReported) return;
                    this.#resourceFilterErrorReported = true;
                    filters.onError(error);
                  }
                : filters.onError,
            )
          : this.#sanitizeDefault
            ? sanitize(event)
            : event;
        if (isResource && event.type === 'before') {
          // A filter that rewrote the `before` into an invalid one (a changed id, a non-finite time, and on a bridge row a missing or
          // earlier-than-start `finish`) drops the pair.
          const bridge = event.finish !== undefined;
          if (out !== null) {
            const finish = out.finish;
            if (
              out.id !== event.id ||
              out.type !== 'before' ||
              out.mechanism !== 'resource' ||
              typeof out.initiator !== 'string' ||
              !NumberIsFinite(out.timestamp) ||
              (bridge &&
                (typeof finish !== 'number' || !NumberIsFinite(finish) || finish < out.timestamp))
            ) {
              out = null;
            }
          }
          if (out !== null && !bridge) {
            // `finish` is bridge-only: a stored `before` never carries it, whatever a filter added.
            const { finish: _drop, ...stored } = out;
            out = stored;
          }
          this.#resourcePair = {
            id: event.id,
            kept: out !== null,
            finish: bridge ? out?.finish : undefined,
            start: out?.timestamp ?? event.timestamp,
          };
        }
        if (isCompleteOfPair) {
          const pair = this.#pairOfComplete as {
            id: string;
            finish: number | undefined;
            start: number;
          };
          // On a bridge pair the complete's timestamp is the finish the `before` carried, whatever a filter did to it.
          // `finish` is bridge-only and lives on the `before`: never on the written complete.
          const { finish: _finish, ...written } = out ?? sanitize(event);
          // A stored pair keeps its order: a rewritten complete time that is not a number, or earlier than the (possibly rewritten) before,
          // falls back to the original complete time, never earlier than the before.
          const own =
            NumberIsFinite(written.timestamp) && written.timestamp >= pair.start
              ? written.timestamp
              : MathMax(event.timestamp, pair.start);
          const timestamp = pair.finish ?? own;
          this.capture('network', timestamp, {
            ...written,
            id: pair.id,
            type: 'complete',
            mechanism: 'resource',
            initiator: typeof written.initiator === 'string' ? written.initiator : event.initiator,
            timestamp,
          });
        } else if (out !== null) {
          this.capture('network', out.timestamp, out);
        }
      }),
    );
  }

  protected override onStop(): void {
    for (const off of this.#offs) {
      off();
    }
    this.#offs = [];
  }
}

/**
 * The shared network capture provider: consumes network sources → `network` entries. Gated by
 * `captureNetwork`.
 *
 * Two behaviors worth knowing before wiring a `setNetworkEventFilter` callback (both intentional,
 * Android-parity — see the comments in `onStart` above for the full rationale):
 *  - Installing a filter REPLACES the default PII sanitizer for network entries; it does not layer on
 *    top of it (XOR, not AND).
 *  - A filter's veto (returning `null`) applies to the ONE stage-entry it was called with (`before`,
 *    `complete`, `error`, …), not the whole logical request — a request that emits multiple stages
 *    needs the filter to veto each of them. EXCEPTION: a sub-resource pair (`mechanism: 'resource'`) is vetoed
 *    by its `before` (the `complete` follows; a veto of the `complete` alone is ignored).
 */
export function createNetworkCaptureProvider(...sources: NetworkSource[]): CaptureProvider {
  return new NetworkCaptureProvider('network', sources);
}

/**
 * A SECOND network capture provider over sources that must reach `network.json` through the same gate, redaction
 * and filter as the umbrella's, but must NOT be seen by the umbrella's other subscribers (the HTTP-error detector, APM
 * spans, which treat a `fetch` entry as a real request). Same behaviour as {@link createNetworkCaptureProvider}; only
 * the registry `name` differs (a client refuses two providers of one name).
 */
export function createNetworkSourceProvider(
  name: string,
  ...sources: NetworkSource[]
): CaptureProvider {
  return new NetworkCaptureProvider(name, sources);
}
