import { InterceptorBase, nextCarrierId } from '@bugsee/core';
import type { NetworkEvent, NetworkStage } from '@bugsee/protocol';
import { MathMax, MathMin, NumberIsFinite, sha256HexSyncShort } from '@bugsee/util';
import { absolutizeUrl } from './absolutize-url';
import type { Defer, Deferral } from './deferred-writes';
import type { NetworkSource } from './network-provider';

// SUB-RESOURCE network rows from Resource Timing (#831, docs/design/resource-timing-network.md). The browser loads scripts, styles,
// images, fonts and frames by itself, so no interceptor sees them; a live `PerformanceObserver({type:'resource', buffered:true})`
// does. Each surviving entry becomes TWO rows sharing one id (a `before` at its start and a `complete`/`error` at its end, so the
// viewer draws a real duration; a lone complete is drawn from the start of the recording), posted together after the resource
// finished (both back-dated).
//
// DEDUPE is by initiator, never by time (a 2 ms window missed 40 % of WebKit pairs, measured): `fetch`, `xmlhttprequest` and `beacon`
// entries are the transports the SDK intercepts and are skipped outright (known loss: a fetch the SDK could not intercept goes
// unreported). An `other` entry (SSE, and sendBeacon on Firefox/WebKit) is matched against the URLs the SDK's own sse/beacon
// leaves reported (a WebSocket / WebTransport never appears in Resource Timing). Entries that look failed (status >= 400, or hidden) from an element the resource-error detector listens on (img, script, link, media, iframe, a stylesheet font) are held 100 ms (at most 256 at a time: the oldest beyond that is released at once, never discarded unseen; like every row it still passes the token bucket and caps) so the resource-error source
// (#492), whose `error` event races the observer differently per engine, can claim them: an entry it reported as failed is dropped,
// whatever its status (that failure is already a row; a refused connection is status 0 in Chromium, a cross-origin one is hidden everywhere).
// An unclaimed hidden-status entry stays a `complete` with NO status, which the viewer shows as n/a, never as success or error.
//
// It rides its OWN provider, never the umbrella (the HTTP-error detector and APM spans treat the umbrella's rows as real requests).
// It never touches the resource-timing buffer (the application's, and APM / attribution read it).

/** Resource Timing entry fields this reads (everything is optional: engines differ). */
interface ResourceEntryLike {
  name?: unknown;
  initiatorType?: unknown;
  startTime?: unknown;
  duration?: unknown;
  responseEnd?: unknown;
  responseStatus?: unknown;
  encodedBodySize?: unknown;
  transferSize?: unknown;
  nextHopProtocol?: unknown;
  renderBlockingStatus?: unknown;
  deliveryType?: unknown;
  [key: string]: unknown;
}

interface ObserverLike {
  observe(options: { type: string; buffered: boolean }): void;
  disconnect(): void;
}

interface ObserverCtor {
  new (callback: (list: { getEntries(): unknown[] }) => void): ObserverLike;
  supportedEntryTypes?: readonly string[];
}

/** The injected surfaces (the real globals by default; see {@link defaultResourceTimingEnv}). */
export interface ResourceTimingEnv {
  PerformanceObserver?: ObserverCtor | undefined;
  performance?: { now(): number; timeOrigin?: number } | undefined;
  /**
   * `performance.timeOrigin` (ms, epoch). BRIDGE rows (option `urlKey`) are stamped `timeOrigin + entry time`: ONE monotonic clock, the
   * native host anchors it. STORED rows are anchored on the wall clock at write time instead (see `#emit`). Default: the `performance`
   * object's own, else derived once from `now() - performance.now()`.
   */
  timeOrigin?: number | undefined;
  /** Wall clock: anchors stored rows, and derives a missing `timeOrigin`. */
  now: () => number;
  setTimer(callback: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

export interface ResourceTimingSourceOptions {
  /** The realm carrier the `p<n>` ids count on (default `globalThis`): a relaunch in the same document continues the sequence. */
  carrier?: object;
  /** Sources whose rows mark a URL as already reported (the sse and sendBeacon leaves, via the umbrella). */
  claims?: readonly NetworkSource[];
  /** Sources that report FAILED loads (the #492 resource-error source): any `error` row marks the URL failed. */
  failureSources?: readonly NetworkSource[];
  /** Recording window (ms): entries that ended before `now - window` are not written. Default 60 000. */
  recordingWindowMs?: number;
  /** Sustained resources per second. Default 10 (see {@link resourceRowsPerSecond}). */
  ratePerSecond?: number;
  /** Token-bucket burst. Default 100. */
  burst?: number;
  /** Hard cap of ROWS per session (not per activation; a resource writes two). Default 5 000. */
  maxPerSession?: number;
  /**
   * WebView BRIDGE rows only (never stored; see bugsee/specs network.md): add `custom.urlKey` and the top-level `finish` on the `before`.
   * Default false: a browser / Electron / worker stores its pairs directly, and the `complete` carries the finish time.
   */
  urlKey?: boolean;
  /** Called once when the per-session cap is reached. */
  onLimit?: (message: string) => void;
  onError?: (error: unknown) => void;
  /**
   * Runs one SYNCHRONOUS batch of writes (all the entries of one observer callback, or the held ones written together), so a host whose
   * transport costs per message can send their rows as one (the WebView bridge, #915). It must call `run` once, before returning.
   */
  group?: (run: () => void) => void;
  /**
   * Defers the writing (`deferredWrites`): entries are only queued as the observer delivers them and written when the host's
   * scheduler runs. Rows keep their own times, and budgets, the window and claims are judged as of each entry's arrival; {@link
   * ResourceTimingSource.flushHeld} writes everything that waits. Without it, entries are written as observed.
   */
  defer?: Defer;
}

/** The wire limit of `initiator` (native truncates or rejects beyond it); real initiator types are a few characters. */
const MAX_INITIATOR_CHARS = 64;
const ROWS_PER_RESOURCE = 2; // before + complete
const DEFAULT_RATE = 10;
const DEFAULT_BURST = 100;
const DEFAULT_MAX_PER_SESSION = 5000;
const DEFAULT_WINDOW_MS = 60_000;
const HOLD_MS = 100;
/** At most this many entries wait for the failure detector; the oldest beyond it is written at once, never dropped. */
const MAX_HELD = 256;
/** The initiators the resource-error detector listens for (an element `error` event); only these can be claimed, so only these wait. */
const DETECTABLE_INITIATORS = new Set([
  'img',
  'script',
  'link',
  'video',
  'audio',
  'source',
  'iframe',
]);
/** A font a stylesheet loads (initiator `css`): the detector reports a failed font by its URL, so these wait too. */
const FONT_PATH = /\.(?:woff2?|ttf|otf|eot)$/i;
const MAX_CLAIMS = 256;
/** A claim covers entries that started no earlier than this before it (ms). */
const CLAIM_SLACK_MS = 50;
/** A failure report counts for an entry when it came within this long after the entry ended (ms). */
const FAILURE_WINDOW_MS = 1000;
const AVERAGE_RESOURCE_BYTES = 800;
const STORE_SHARE = 0.03;

const SKIPPED_INITIATORS = new Set(['fetch', 'xmlhttprequest', 'beacon']);
// Only transports that DO show up in Resource Timing (a WebSocket / WebTransport never does).
const CLAIMING_MECHANISMS = new Set(['sse', 'beacon']);
const TIMING_KEYS = [
  'startTime',
  'duration',
  'domainLookupStart',
  'domainLookupEnd',
  'connectStart',
  'connectEnd',
  'secureConnectionStart',
  'requestStart',
  'responseStart',
  'responseEnd',
  'fetchStart',
  'redirectStart',
  'redirectEnd',
  'workerStart',
  'transferSize',
  'encodedBodySize',
  'decodedBodySize',
] as const;

/**
 * Sustained resources per second so that resource rows stay near 3 % of `maxDataSize` per recording window
 * (about 0.8 KB per resource), clamped to 1..10. No `maxDataSize` (or 0) is the default budget, 10.
 */
export function resourceRowsPerSecond(
  maxDataSizeBytes: number | undefined,
  windowSeconds: number,
): number {
  if (
    maxDataSizeBytes === undefined ||
    !NumberIsFinite(maxDataSizeBytes) ||
    maxDataSizeBytes <= 0
  ) {
    return DEFAULT_RATE;
  }
  const perWindow = (maxDataSizeBytes * STORE_SHARE) / AVERAGE_RESOURCE_BYTES;
  return MathMin(DEFAULT_RATE, MathMax(1, perWindow / MathMax(1, windowSeconds)));
}

/** Does this engine deliver `resource` entries to an observer? (Node and Bun advertise it but deliver nothing useful: launchers there do not install the source.) */
export function isResourceTimingSupported(
  env: Pick<ResourceTimingEnv, 'PerformanceObserver' | 'performance'>,
): boolean {
  const supported = env.PerformanceObserver?.supportedEntryTypes;
  // The source reads `performance.now()` on every row: a host that replaced `performance` with something that has no clock is not supported.
  return supported?.includes('resource') === true && typeof env.performance?.now === 'function';
}

/** The ambient globals as an environment. */
export function defaultResourceTimingEnv(now?: () => number): ResourceTimingEnv {
  const g = globalThis as unknown as {
    PerformanceObserver?: ObserverCtor;
    performance?: { now(): number; timeOrigin?: number };
    setTimeout(callback: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
  };
  return {
    PerformanceObserver: g.PerformanceObserver,
    performance: g.performance,
    timeOrigin: g.performance?.timeOrigin,
    now: now ?? (() => Date.now()),
    setTimer: (callback, ms) => g.setTimeout(callback, ms),
    clearTimer: (handle) => g.clearTimeout(handle),
  };
}

/** Absolute URL without its fragment: the key both the claims and the entries are compared by. */
const keyOf = (url: string): string => {
  let absolute = absolutizeUrl(url);
  try {
    // The browser's canonical form (Resource Timing `name`): host case, default port, percent-encoding. A URL that does not parse keeps its text.
    absolute = new (globalThis as unknown as { URL: new (u: string) => { href: string } }).URL(
      absolute,
    ).href;
  } catch {
    /* not an absolute URL: compared as written */
  }
  const hash = absolute.indexOf('#');
  return hash < 0 ? absolute : absolute.slice(0, hash);
};

const num = (value: unknown): number | undefined =>
  typeof value === 'number' && NumberIsFinite(value) ? value : undefined;

/** The entry's finish time on the performance clock, as `#emit` computes it; an unreadable entry sorts last. */
const finishOf = (raw: unknown): number => {
  if (raw === null || typeof raw !== 'object') return -Infinity;
  const entry = raw as ResourceEntryLike;
  const responseEnd = num(entry.responseEnd);
  if (responseEnd !== undefined && responseEnd > 0) return responseEnd;
  return (num(entry.startTime) ?? 0) + (num(entry.duration) ?? 0);
};

/** A copy ordered newest finish first (stable for equal finishes). */
const newestFinishFirst = (entries: readonly unknown[]): unknown[] =>
  [...entries].sort((a, b) => {
    const x = finishOf(a);
    const y = finishOf(b);
    return x === y ? 0 : y > x ? 1 : -1;
  });

interface Claim {
  /** When this URL's first (or latest `before`) row of a claiming transport was seen: an entry that STARTED before it is an older request. */
  at?: number;
  /** When a failure source last reported this URL failed (an element `error` event), if it did. */
  failedAt?: number;
  /** The failure's own stamp on the performance clock, when the source gave a plausible one. */
  failedOwnAt?: number;
}

interface Queued {
  entry: ResourceEntryLike;
  initiator: string;
  /** When the observer delivered it, on the performance clock. */
  at: number;
}

interface Held {
  entry: ResourceEntryLike;
  /** A deferred entry: the time it is judged at (its arrival plus the hold). */
  at?: number | undefined;
  /** Wall time (the env clock) at which the hold ends: every entry gets the full hold, not the remainder of a batch's. */
  due: number;
}

export interface ResourceTimingSource extends InterceptorBase<Record<NetworkStage, NetworkEvent>> {
  /** Subscribe to another source's rows as "this URL was already reported" (released when the source stops). Returns an unsubscribe. */
  addClaimSource(source: NetworkSource): () => void;
  /** Same, for a source that reports FAILED loads. */
  addFailureSource(source: NetworkSource): () => void;
  /**
   * Write every entry still queued or waiting out the detector hold, now (the page is being hidden or the worker stopped: the timer may never
   * fire). A URL the failure source already reported is still skipped; nothing else is checked.
   */
  flushHeld(): void;
  /** Write what is deferred and not yet written, now. Entries waiting out the detector hold stay held. */
  flushQueued(): void;
}

class ResourceTimingSourceImpl
  extends InterceptorBase<Record<NetworkStage, NetworkEvent>>
  implements ResourceTimingSource
{
  readonly name = 'resource-timing';
  readonly #env: ResourceTimingEnv;
  readonly #options: ResourceTimingSourceOptions;
  readonly #claimSources: NetworkSource[] = [];
  readonly #failureSources: NetworkSource[] = [];
  readonly #claimOffs = new Map<NetworkSource, () => void>();
  readonly #failureOffs = new Map<NetworkSource, () => void>();
  readonly #claims = new Map<string, Claim>();
  readonly #windowMs: number;
  readonly #rate: number;
  readonly #burst: number;
  readonly #maxPerSession: number;
  #observer: ObserverLike | undefined;
  #pending: Held[] = [];
  #deferral: Deferral<Queued> | undefined;
  /** Set on a RE-activation: entries that ended before it were already seen (or happened while capture was off). */
  #since: number | undefined;
  #activated = false;
  /** The SDK session start on the performance clock (this source is created at launch). */
  readonly #timeOrigin: number;
  #timer: unknown;
  /** Rows admitted this SESSION (survives stop/start of the source). */
  #admitted = 0;
  #limitReported = false;
  #tokens: number;
  #refilledAt: number | undefined;

  constructor(env: ResourceTimingEnv, options: ResourceTimingSourceOptions) {
    super();
    this.#env = env;
    this.#options = options;
    this.#windowMs = options.recordingWindowMs ?? DEFAULT_WINDOW_MS;
    this.#rate = options.ratePerSecond ?? DEFAULT_RATE;
    this.#burst = options.burst ?? DEFAULT_BURST;
    this.#maxPerSession = options.maxPerSession ?? DEFAULT_MAX_PER_SESSION;
    this.#tokens = this.#burst;
    this.#timeOrigin = env.timeOrigin ?? env.performance?.timeOrigin ?? env.now() - this.#now();
    this.#deferral = options.defer?.<Queued>((batch) => this.#writeQueued(batch));
    this.#claimSources.push(...(options.claims ?? []));
    this.#failureSources.push(...(options.failureSources ?? []));
  }

  addClaimSource(source: NetworkSource): () => void {
    return this.#addSource(this.#claimSources, source);
  }

  addFailureSource(source: NetworkSource): () => void {
    return this.#addSource(this.#failureSources, source);
  }

  #addSource(list: NetworkSource[], source: NetworkSource): () => void {
    if (list.includes(source)) return () => undefined;
    list.push(source);
    if (this.#observer !== undefined) {
      this.#follow(source, list === this.#failureSources);
    }
    return () => {
      const at = list.indexOf(source);
      if (at < 0) return;
      list.splice(at, 1);
      const offs = list === this.#failureSources ? this.#failureOffs : this.#claimOffs;
      offs.get(source)?.();
      offs.delete(source);
    };
  }

  #now(): number {
    return this.#env.performance?.now() ?? 0;
  }

  #follow(source: NetworkSource, failures: boolean): void {
    const offs = failures ? this.#failureOffs : this.#claimOffs;
    offs.set(
      source,
      source.onAny((stage, event) => {
        if (typeof event.url !== 'string') return;
        if (!failures && !CLAIMING_MECHANISMS.has(event.mechanism)) return;
        const key = keyOf(event.url);
        const previous = this.#claims.get(key);
        const now = this.#now();
        this.#claims.delete(key); // re-insert at the end: insertion order is the eviction order
        const claim: Claim = { ...previous };
        if (failures) {
          // A failure source (#492) marks the URL failed; it never makes a later successful `other` load look like a claimed transport.
          // Two times: when it was OBSERVED, and the failure's OWN stamp when the source gave a plausible one on the performance clock's
          // epoch (a failure replayed after launch from the early buffer was observed long after it happened). An entry is claimed when
          // EITHER falls in its window, so a stepped wall clock cannot hide a live failure and a late replay is still matched.
          if (stage === 'error') {
            claim.failedAt = now;
            // the failure's stamp is wall time: its age on the performance clock is how long ago it was, by the wall clock
            const own =
              typeof event.timestamp === 'number'
                ? now - (this.#env.now() - event.timestamp)
                : Number.NaN;
            if (NumberIsFinite(own) && own <= now) claim.failedOwnAt = own; // a stamp from the future is not trusted
          }
        } else if (previous?.at === undefined || stage === 'before') {
          // `at` is when the request began (a later message / close must not move it past an entry that started earlier).
          claim.at = now;
        }
        this.#claims.set(key, claim);
        if (this.#claims.size > MAX_CLAIMS) {
          this.#claims.delete(this.#claims.keys().next().value as string);
        }
      }),
    );
  }

  protected onActivate(): void {
    const Observer = this.#env.PerformanceObserver;
    if (Observer === undefined || !isResourceTimingSupported(this.#env)) return;
    if (this.#activated) this.#since = this.#now();
    this.#activated = true;
    for (const source of this.#claimSources) this.#follow(source, false);
    for (const source of this.#failureSources) this.#follow(source, true);
    try {
      // The FIRST delivery is the buffered replay of everything the page loaded before this observer existed. It is handled NEWEST-finish
      // first, so the burst and the session cap go to the entries most likely inside the native session (native applies the session
      // start itself and drops older pairs after they are sent; those still count against the budgets).
      let initial = true;
      const observer = new Observer((list) => {
        const entries = list.getEntries();
        if (!initial) return this.#onEntries(entries);
        initial = false;
        this.#onEntries(newestFinishFirst(entries));
      });
      observer.observe({ type: 'resource', buffered: true });
      this.#observer = observer;
    } catch (error) {
      this.#release();
      this.#options.onError?.(error);
    }
  }

  protected override onDeactivate(): void {
    this.#release();
  }

  #release(): void {
    this.#observer?.disconnect();
    this.#observer = undefined;
    for (const off of [...this.#claimOffs.values(), ...this.#failureOffs.values()]) off();
    this.#claimOffs.clear();
    this.#failureOffs.clear();
    this.#claims.clear();
    if (this.#timer !== undefined) {
      this.#env.clearTimer(this.#timer);
      this.#timer = undefined;
    }
    this.#pending = [];
    this.#deferral?.clear();
  }

  #grouped(run: () => void): void {
    const group = this.#options.group;
    if (group === undefined) run();
    else group(run);
  }

  #onEntries(entries: readonly unknown[]): void {
    const deferral = this.#deferral;
    const queued: Queued[] = [];
    const receive = (): void => {
      for (const raw of entries) {
        try {
          const initiator = this.#screen(raw as ResourceEntryLike | null);
          if (initiator === undefined) continue;
          const entry = raw as ResourceEntryLike;
          if (deferral !== undefined) queued.push({ entry, initiator, at: this.#now() });
          else this.#write(entry, initiator);
        } catch (error) {
          this.#options.onError?.(error);
        }
      }
    };
    if (deferral === undefined) {
      this.#grouped(receive);
      return;
    }
    receive();
    deferral.add(queued);
  }

  #writeQueued(batch: readonly Queued[]): void {
    this.#grouped(() => {
      for (const { entry, initiator, at } of batch) {
        try {
          this.#write(entry, initiator, at);
        } catch (error) {
          this.#options.onError?.(error);
        }
      }
    });
  }

  /** What can be decided at arrival: the initiator of an entry to be written, or undefined for one that is not. */
  #screen(entry: ResourceEntryLike | null): string | undefined {
    if (entry === null || typeof entry !== 'object') return;
    const initiator = entry.initiatorType;
    if (typeof initiator !== 'string' || SKIPPED_INITIATORS.has(initiator)) return;
    if (typeof entry.name !== 'string' || entry.name === '') return;
    if (this.#since !== undefined) {
      const finished = (num(entry.startTime) ?? 0) + (num(entry.duration) ?? 0);
      if (finished < this.#since) return;
    }
    if (initiator === 'other' && this.#claimed(keyOf(entry.name), entry)) return;
    return initiator;
  }

  #write(entry: ResourceEntryLike, initiator: string, at?: number): void {
    const status = num(entry.responseStatus);
    if (status !== undefined && status >= 200 && status < 400) {
      this.#emit(entry, initiator, at);
      return;
    }
    // Failed or status-hidden: the resource-error source may be about to report this URL (the order differs per engine), but only for
    // an element (or a stylesheet font) it listens on; anything else (css images, frame, other) cannot be claimed and is written at once.
    if (
      !DETECTABLE_INITIATORS.has(initiator) &&
      !(initiator === 'css' && FONT_PATH.test((entry.name as string).split(/[?#]/)[0] as string))
    ) {
      this.#emit(entry, initiator, at);
      return;
    }
    this.#pending.push({
      entry,
      due: this.#now() + HOLD_MS,
      ...(at !== undefined ? { at: at + HOLD_MS } : {}),
    });
    if (this.#pending.length > MAX_HELD) this.#settle(this.#pending.shift() as Held);
    this.#arm();
  }

  #claimed(key: string, entry: ResourceEntryLike): boolean {
    const claim = this.#claims.get(key);
    const start = num(entry.startTime) ?? 0;
    return claim?.at !== undefined && start >= claim.at - CLAIM_SLACK_MS;
  }

  flushQueued(): void {
    this.#deferral?.flush();
  }

  flushHeld(): void {
    if (this.#timer !== undefined) {
      this.#env.clearTimer(this.#timer);
      this.#timer = undefined;
    }
    this.flushQueued(); // first: a failed load among them joins the held ones
    const held = this.#pending;
    this.#pending = [];
    this.#grouped(() => {
      for (const one of held) this.#settle(one);
    });
    if (this.#timer !== undefined) {
      this.#env.clearTimer(this.#timer);
      this.#timer = undefined;
    }
  }

  /** One timer for the EARLIEST deadline among the held entries. */
  #arm(): void {
    if (this.#timer !== undefined || this.#pending.length === 0) return;
    const next = this.#pending[0] as Held;
    this.#timer = this.#env.setTimer(() => this.#flush(), MathMax(0, next.due - this.#now()));
  }

  #flush(): void {
    this.#timer = undefined;
    const now = this.#now();
    const held = this.#pending.filter((h) => h.due <= now);
    this.#pending = this.#pending.filter((h) => h.due > now);
    this.#arm();
    this.#grouped(() => {
      for (const one of held) this.#settle(one);
    });
  }

  /** The end of a hold: written unless the failed-resource source (#492) reported this URL meanwhile. */
  #settle({ entry, at }: Held): void {
    try {
      const key = keyOf(entry.name as string);
      const claim = this.#claims.get(key);
      const start = num(entry.startTime) ?? 0;
      // The failure is reported at about the entry's END (an element `error` event), after its start and not long after its end.
      const end = start + (num(entry.duration) ?? 0);
      const within = (at: number | undefined): boolean =>
        at !== undefined && at >= start - CLAIM_SLACK_MS && at <= end + FAILURE_WINDOW_MS;
      const failedClaim = within(claim?.failedAt) || within(claim?.failedOwnAt);
      // The failed-resource source (#492) already wrote this failure, with richer detail: not a second row for it, whatever the
      // status (a refused connection is status 0 in Chromium, and a cross-origin one is hidden everywhere).
      if (failedClaim) return;
      this.#emit(entry, entry.initiatorType as string, at);
    } catch (error) {
      this.#options.onError?.(error);
    }
  }

  /** Token bucket + session cap; true when a resource may be written. */
  #admit(now: number): boolean {
    if (this.#admitted + ROWS_PER_RESOURCE > this.#maxPerSession) {
      if (!this.#limitReported) {
        this.#limitReported = true;
        this.#options.onLimit?.(
          `Bugsee: resource-timing rows stopped at the per-session cap of ${this.#maxPerSession} rows`,
        );
      }
      return false;
    }
    if (this.#refilledAt !== undefined) {
      // an entry judged at an earlier time than the last one (a held one behind a deferred batch) refills nothing
      this.#tokens = MathMin(
        this.#burst,
        this.#tokens + (MathMax(0, now - this.#refilledAt) / 1000) * this.#rate,
      );
    }
    this.#refilledAt = MathMax(now, this.#refilledAt ?? now);
    if (this.#tokens < 1) return false;
    this.#tokens -= 1;
    this.#admitted += ROWS_PER_RESOURCE;
    return true;
  }

  #emit(entry: ResourceEntryLike, initiator: string, at?: number): void {
    const startTime = num(entry.startTime) ?? 0;
    const duration = num(entry.duration) ?? 0;
    const responseEnd = num(entry.responseEnd);
    const endTime =
      responseEnd !== undefined && responseEnd > 0 ? responseEnd : startTime + duration;
    // The entry's own (monotonic) times as row timestamps. A STORED row (browser, Electron renderer, worker) is anchored on the wall
    // clock every other row of the bundle uses, from ONE reading of both clocks per pair (so the duration is exact and a sleep or a
    // clock adjustment cannot shift it away from the rows around it). A BRIDGE row keeps the one monotonic clock `origin + time`:
    // the native host does the anchoring with the shared `mono`.
    const bridge = this.#options.urlKey === true;
    const anchorWall = this.#env.now();
    const anchorPerf = this.#now();
    const wall = (t: number): number =>
      bridge ? this.#timeOrigin + t : anchorWall - (anchorPerf - t);
    const judgedAt = at ?? this.#now();
    if (endTime < judgedAt - this.#windowMs) return;
    // The `before` row carries the FINISH time (== its complete's timestamp) so a native host judges each row alone; never earlier than its own time.
    const beginTime = startTime;
    const finishTime = MathMax(endTime, beginTime);
    const endWall = wall(finishTime);
    if (!this.#admit(judgedAt)) return;

    const name = entry.name as string;
    const id = nextCarrierId('p', this.#options.carrier);
    const base = {
      id,
      sequence: id,
      mechanism: 'resource',
      url: name,
      method: 'GET',
      initiator: initiator.slice(0, MAX_INITIATOR_CHARS),
    } as const;
    const urlKey =
      this.#options.urlKey === true ? sha256HexSyncShort(name.split('#')[0] as string) : undefined;

    this.emit('before', {
      ...base,
      timestamp: wall(beginTime),
      ...(this.#options.urlKey === true ? { finish: endWall } : {}),
      type: 'before',
      ...(urlKey !== undefined ? { custom: { urlKey } } : {}),
    });

    const timings: Record<string, number> = {};
    for (const k of TIMING_KEYS) {
      const v = num(entry[k]);
      if (v !== undefined) timings[k] = v;
    }
    const custom: NonNullable<NetworkEvent['custom']> = { timings };
    if (typeof entry.nextHopProtocol === 'string' && entry.nextHopProtocol !== '') {
      custom.protocol = entry.nextHopProtocol;
    }
    if (entry.renderBlockingStatus === 'blocking') custom.renderBlocking = 'blocking';
    if (entry.deliveryType === 'cache') custom.delivery = 'cache';
    if (urlKey !== undefined) custom.urlKey = urlKey;
    const status = num(entry.responseStatus);
    const encoded = num(entry.encodedBodySize);
    const transfer = num(entry.transferSize);
    const size =
      encoded !== undefined && encoded > 0
        ? encoded
        : transfer !== undefined && transfer > 0
          ? transfer
          : undefined;
    this.emit('complete', {
      ...base,
      timestamp: endWall,
      type: 'complete',
      ...(size !== undefined ? { size } : {}),
      ...(status !== undefined && status > 0 ? { status } : {}),
      custom,
    });
  }
}

/** The Resource Timing network source. Subscribing activates the observer; the last unsubscribe disconnects it. */
export function createResourceTimingSource(
  env: ResourceTimingEnv,
  options: ResourceTimingSourceOptions = {},
): ResourceTimingSource {
  return new ResourceTimingSourceImpl(env, options);
}
