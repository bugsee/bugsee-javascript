import {
  type EventSubscribable,
  getOrCreateInterceptor,
  type Interceptor,
  InterceptorBase,
} from '@bugsee/core';
import { sanitizeErrorMessage } from '@bugsee/protocol';
import {
  MathMax,
  MathMin,
  MathRound,
  NumberIsFinite,
  ObjectKeys,
  ReflectApply,
  ReflectConstruct,
} from '@bugsee/util';
import { hostRead } from './host-global';

// Browser WEBRTC CONNECTION-HEALTH SOURCE (opt-in, `captureWebRtc`): "the call dropped" / "the audio was choppy" cannot be
// diagnosed without the connection's state history and its quality numbers. This source wraps the page's `RTCPeerConnection`
// CONSTRUCTOR (a Proxy with a `construct` trap: statics, `instanceof` and subclassing keep working, and the application gets
// the very object the engine built) and, for every connection created while it is active, listens to
// `connectionstatechange`, `iceconnectionstatechange` and `icecandidateerror`, and reads `getStats()` on request.
// Only connections built through the wrapped constructor are seen: not those that exist before the source activates, nor ones
// made from a constructor reference or subclass saved before it did. Restored on deactivation, unless someone wrapped
// the constructor on top of ours since.
//
// PRIVACY. ICE candidates, candidate/error `address` and `port` fields, SDP and stats other than the handful of NUMBERS read
// below are never read, so they can never be sent. The ICE server `url` of an `icecandidateerror` is reduced to
// `scheme:host[:port]` (no query, no credentials), and a host that is an IP literal is replaced by `<address>`.
// KNOWN DIFFERENCE: while wrapped, `RTCPeerConnection.prototype.constructor` is still the original, so `pc.constructor === window.RTCPeerConnection` is false.
// Listeners are attached through the platform's own `EventTarget` methods, never the connection's: the construct trap runs before a
// subclass's constructor body, so an overridden `addEventListener` may touch fields that do not exist yet.
// Observe-only: nothing here can throw into the application's dispatch.

const KEYS = ['RTCPeerConnection', 'webkitRTCPeerConnection'] as const;
/** Connections followed at once. A page that leaks unclosed ones cannot grow this without bound. */
const MAX_TRACKED = 20;
/** Connections whose stats are read per sample. */
const MAX_SAMPLED = 5;
const MAX_TEXT = 128;
/** A `getStats()` that has not settled by then is abandoned, so one hung connection cannot stall every later sample. */
export const STATS_TIMEOUT_MS = 3000;

const timers = globalThis as unknown as {
  setTimeout(cb: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

function withTimeout<T>(work: PromiseLike<T> | T, ms: number): Promise<T | undefined> {
  let handle: unknown;
  const timeout = new Promise<undefined>((resolve) => {
    handle = timers.setTimeout(() => resolve(undefined), ms);
  });
  return Promise.race([Promise.resolve(work), timeout]).finally(() => timers.clearTimeout(handle));
}
const MAX_HOST = 100;

const CONNECTION_STATES = new Set([
  'new',
  'connecting',
  'connected',
  'disconnected',
  'failed',
  'closed',
]);
const ICE_STATES = new Set([
  'new',
  'checking',
  'connected',
  'completed',
  'disconnected',
  'failed',
  'closed',
]);

export interface WebRtcStateChange {
  /** `peer`: `connectionState`; `ice`: `iceConnectionState`. */
  kind: 'peer' | 'ice';
  state: string;
}

export interface WebRtcIceError {
  errorCode?: number;
  errorText?: string;
  /** The ICE server address as `scheme:host[:port]`; an IP-literal host is `<address>`. */
  url?: string;
}

/** The health numbers of one sample (worst across connections); each is absent when nothing reported it. */
export interface WebRtcSample {
  rttMs?: number;
  lossPct?: number;
  jitterMs?: number;
  outgoingBitrateBps?: number;
}

export type WebRtcEvents = { state: WebRtcStateChange; iceerror: WebRtcIceError };

/** What the producer and provider use of the source. */
export interface WebRtcSource extends Pick<EventSubscribable<WebRtcEvents>, 'on'> {
  sample(): Promise<WebRtcSample | undefined>;
}

interface Counters {
  lost: number;
  received: number;
}

interface PeerLike {
  connectionState?: unknown;
  iceConnectionState?: unknown;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
  getStats?: unknown;
}

interface Tracked {
  off: () => void;
  previous: Map<string, Counters>;
}

const clip = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' ? value.slice(0, max) : undefined;

/** A finite, non-negative number, or undefined. */
const metric = (value: unknown): number | undefined =>
  typeof value === 'number' && NumberIsFinite(value) && value >= 0 ? value : undefined;

const round = (value: number, decimals: number): number => {
  const factor = 10 ** decimals;
  return MathRound(value * factor) / factor;
};

const ICE_URL = /^(stuns?|turns?):(?:\/\/)?(\[[^\]]*\]|[^:/?#\s]+)(?::(\d{1,5}))?/i;
// IPv4 and IPv6 forms inside free text (an engine or a TURN server may echo the address it failed on).
// An IPv6 form ending in a dotted quad (`::ffff:10.0.0.5`, NAT64) comes first so its octets are not left behind; the IPv4 alternative
// has digit/dot lookarounds instead of `\b`, which would miss an address glued to a letter or underscore.
const IP_IN_TEXT =
  /\[?(?:[0-9a-fA-F]{0,4}:){2,6}\d{1,3}(?:\.\d{1,3}){3}\]?|\[?(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}\]?|(?<!\d)(?<!\d\.)\d{1,3}(?:\.\d{1,3}){3}(?!\.?\d)/g;
const HOSTNAME = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;
// Any all-numeric host is an address in some notation: dotted quad, short form (`10.1`), decimal (`3232235777`) or hex (`0x7f000001`).
const NUMERIC_PART = '(?:0[xX][0-9a-fA-F]*|\\d+)';
const IPV4 = new RegExp(`^${NUMERIC_PART}(?:\\.${NUMERIC_PART})*$`);

/**
 * `scheme:host[:port]` of an ICE server address (`turn:turn.example.com:3478?transport=udp` -> `turn:turn.example.com:3478`).
 * The query is dropped, and a host that is an IPv4 or IPv6 literal becomes `<address>`. Undefined for anything that is not an
 * ICE server address.
 */
export function iceServerLabel(url: unknown): string | undefined {
  if (typeof url !== 'string') return undefined;
  const match = ICE_URL.exec(url.slice(0, 512));
  if (match === null) return undefined;
  // Anything after the host and port but a query (userinfo, `;params`, an unbracketed IPv6) is not a clean server address.
  const rest = url.slice(0, 512).slice(match[0].length);
  if (rest !== '' && !rest.startsWith('?')) return undefined;
  const host = match[2] as string;
  if (!HOSTNAME.test(host) && !host.startsWith('[')) return undefined;
  const shown = host.startsWith('[') || IPV4.test(host) ? '<address>' : host.slice(0, MAX_HOST);
  return `${(match[1] as string).toLowerCase()}:${shown}${match[3] !== undefined ? `:${match[3]}` : ''}`;
}

/**
 * Reduces an `RTCStatsReport` to the four health numbers. Reads only numeric fields (`currentRoundTripTime`,
 * `availableOutgoingBitrate`, `packetsLost`, `packetsReceived`, `jitter`, `fractionLost`, `roundTripTime`) and the stream `id`
 * used to turn the cumulative packet counters into an interval figure (`previous` holds the last counters per stream and is
 * updated). Undefined when the report is not iterable or carries none of them.
 */
export function summarizeStats(
  report: unknown,
  previous: Map<string, Counters>,
): WebRtcSample | undefined {
  const forEach = (report as { forEach?: unknown } | null | undefined)?.forEach;
  if (typeof forEach !== 'function') return undefined;
  let pair: Record<string, unknown> | undefined;
  let selectedId: unknown;
  const pairsById = new Map<string, Record<string, unknown>>();
  let lostDelta = 0;
  let receivedDelta = 0;
  let jitter: number | undefined;
  let remoteLoss: number | undefined;
  let remoteRtt: number | undefined;
  // The counters of THIS report: the table is rebuilt from them, so a stream that ended is forgotten and a live one is never evicted.
  const seen = new Map<string, Counters>();
  ReflectApply(forEach, report, [
    (stat: unknown) => {
      const s = stat as Record<string, unknown> | null;
      if (typeof s !== 'object' || s === null) return;
      switch (s.type) {
        case 'transport':
          // The standard pointer to the pair in use; a plain id.
          if (typeof s.selectedCandidatePairId === 'string') selectedId = s.selectedCandidatePairId;
          break;
        case 'candidate-pair':
          if (typeof s.id === 'string') pairsById.set(s.id, s);
          // The pair in use: succeeded and nominated/selected (`selected` is Firefox's name for it).
          if (s.state === 'succeeded' && (s.nominated === true || s.selected === true)) {
            if (pair === undefined || s.selected === true) pair = s;
          }
          break;
        case 'inbound-rtp': {
          const j = metric(s.jitter);
          if (j !== undefined) jitter = MathMax(jitter ?? 0, j);
          const lost = typeof s.packetsLost === 'number' ? MathMax(0, s.packetsLost) : undefined;
          const received = metric(s.packetsReceived);
          if (typeof s.id !== 'string' || lost === undefined || received === undefined) break;
          if (!NumberIsFinite(lost)) break;
          const before = previous.get(s.id) ?? { lost: 0, received: 0 };
          lostDelta += MathMax(0, lost - before.lost);
          receivedDelta += MathMax(0, received - before.received);
          seen.set(s.id, { lost, received });
          break;
        }
        case 'remote-inbound-rtp': {
          const j = metric(s.jitter);
          if (j !== undefined) jitter = MathMax(jitter ?? 0, j);
          const f = metric(s.fractionLost);
          if (f !== undefined) remoteLoss = MathMax(remoteLoss ?? 0, f * 100);
          const r = metric(s.roundTripTime);
          if (r !== undefined) remoteRtt = MathMax(remoteRtt ?? 0, r);
          break;
        }
        default:
      }
    },
  ]);
  previous.clear();
  for (const [id, counters] of seen) previous.set(id, counters);
  if (typeof selectedId === 'string') pair = pairsById.get(selectedId) ?? pair;
  const out: WebRtcSample = {};
  const rtt = metric(pair?.currentRoundTripTime) ?? remoteRtt;
  if (rtt !== undefined) out.rttMs = round(rtt * 1000, 1);
  const total = lostDelta + receivedDelta;
  const inboundLoss = total > 0 ? (lostDelta / total) * 100 : undefined;
  if (inboundLoss !== undefined || remoteLoss !== undefined) {
    out.lossPct = round(MathMin(100, MathMax(inboundLoss ?? 0, remoteLoss ?? 0)), 2);
  }
  if (jitter !== undefined) out.jitterMs = round(jitter * 1000, 1);
  // `0` is the estimate before the first measurement, not "no bandwidth": rounded, a zero is a gap.
  const bitrate = metric(pair?.availableOutgoingBitrate);
  if (bitrate !== undefined && MathRound(bitrate) > 0) out.outgoingBitrateBps = MathRound(bitrate);
  return ObjectKeys(out).length === 0 ? undefined : out;
}

/** The worst of several samples: the largest rtt, loss and jitter, the smallest bitrate. */
export function worstOf(
  samples: ReadonlyArray<WebRtcSample | undefined>,
): WebRtcSample | undefined {
  const out: WebRtcSample = {};
  for (const s of samples) {
    if (s === undefined) continue;
    if (s.rttMs !== undefined) out.rttMs = MathMax(out.rttMs ?? 0, s.rttMs);
    if (s.lossPct !== undefined) out.lossPct = MathMax(out.lossPct ?? 0, s.lossPct);
    if (s.jitterMs !== undefined) out.jitterMs = MathMax(out.jitterMs ?? 0, s.jitterMs);
    if (s.outgoingBitrateBps !== undefined) {
      out.outgoingBitrateBps = MathMin(
        out.outgoingBitrateBps ?? s.outgoingBitrateBps,
        s.outgoingBitrateBps,
      );
    }
  }
  return ObjectKeys(out).length === 0 ? undefined : out;
}

const isConnected = (pc: PeerLike): boolean => {
  const state = hostRead(() => pc.connectionState);
  if (typeof state === 'string') return state === 'connected';
  const ice = hostRead(() => pc.iceConnectionState);
  return ice === 'connected' || ice === 'completed';
};

/** A call in progress, including a brief `disconnected` blip or a connection still being set up: never displaced by a newer one. */
const isInUse = (pc: PeerLike): boolean => {
  const state = hostRead(() => pc.connectionState);
  if (typeof state === 'string')
    return state === 'connected' || state === 'disconnected' || state === 'connecting';
  const ice = hostRead(() => pc.iceConnectionState);
  return ice === 'connected' || ice === 'completed' || ice === 'disconnected' || ice === 'checking';
};

class WebRtcSourceImpl extends InterceptorBase<WebRtcEvents> implements WebRtcSource {
  readonly name = 'browser-webrtc';
  readonly #win: object;
  readonly #onError: ((error: unknown) => void) | undefined;
  readonly #tracked = new Map<PeerLike, Tracked>();
  #wrapped: Array<{ key: string; original: unknown; proxy: unknown }> = [];
  #active = false;
  /** The platform's own `EventTarget` methods: the construct trap runs before a subclass's constructor body, so an overridden `addEventListener` may touch fields that do not exist yet. */
  #nativeAdd: ((...args: never[]) => unknown) | undefined;
  #nativeRemove: ((...args: never[]) => unknown) | undefined;

  constructor(win: object, onError?: (error: unknown) => void) {
    super(onError);
    this.#win = win;
    this.#onError = onError;
  }

  protected onActivate(): void {
    this.#active = true;
    const win = this.#win as Record<string, unknown>;
    const proto = hostRead(
      () => (win.EventTarget as { prototype?: Record<string, unknown> } | undefined)?.prototype,
      this.#onError,
    );
    this.#nativeAdd = undefined;
    this.#nativeRemove = undefined;
    const add = hostRead(() => proto?.addEventListener, this.#onError);
    const remove = hostRead(() => proto?.removeEventListener, this.#onError);
    if (typeof add === 'function' && typeof remove === 'function') {
      this.#nativeAdd = add as (...args: never[]) => unknown;
      this.#nativeRemove = remove as (...args: never[]) => unknown;
    }
    const proxies = new Map<unknown, unknown>();
    for (const key of KEYS) {
      const original = hostRead(() => win[key], this.#onError);
      if (typeof original !== 'function') continue;
      let proxy = proxies.get(original);
      if (proxy === undefined) {
        proxy = new Proxy(original as new (...args: unknown[]) => object, {
          construct: (target, args, newTarget) => {
            // The application's own constructor call: its errors and its result are untouched.
            const pc = ReflectConstruct(target, args, newTarget);
            // A reference kept past deactivation still constructs, untracked.
            if (this.#active) this.#track(pc as PeerLike);
            return pc;
          },
        });
        proxies.set(original, proxy);
      }
      try {
        win[key] = proxy;
        this.#wrapped.push({ key, original, proxy });
      } catch (error) {
        this.#report(error);
      }
    }
  }

  protected override onDeactivate(): void {
    this.#active = false;
    const win = this.#win as Record<string, unknown>;
    for (const { key, original, proxy } of this.#wrapped) {
      try {
        if (win[key] === proxy) win[key] = original;
      } catch (error) {
        this.#report(error);
      }
    }
    this.#wrapped = [];
    for (const tracked of [...this.#tracked.values()]) tracked.off();
    this.#tracked.clear();
  }

  #report(error: unknown): void {
    try {
      this.#onError?.(error);
    } catch {
      // the reporter itself failed
    }
  }

  /** Browsers fire no state event when `close()` is called, so closed connections are found by reading their state. */
  #prune(): void {
    for (const [pc, tracked] of [...this.#tracked]) {
      if (
        hostRead(() => pc.connectionState) === 'closed' ||
        hostRead(() => pc.iceConnectionState) === 'closed'
      ) {
        tracked.off();
        this.#tracked.delete(pc);
      }
    }
  }

  #evictOldestIdle(): void {
    for (const [pc, tracked] of this.#tracked) {
      if (isInUse(pc)) continue;
      tracked.off();
      this.#tracked.delete(pc);
      return;
    }
  }

  #track(pc: PeerLike): void {
    try {
      if (this.#tracked.has(pc)) return; // reached through two stacked wrappers
      if (this.#tracked.size >= MAX_TRACKED) this.#prune();
      // Still full: throwaway connections that were never closed must not block the calls that matter, so the oldest one that is not connected makes room.
      if (this.#tracked.size >= MAX_TRACKED) this.#evictOldestIdle();
      const nativeAdd = this.#nativeAdd;
      const nativeRemove = this.#nativeRemove;
      if (
        this.#tracked.size >= MAX_TRACKED ||
        (nativeAdd === undefined && typeof pc.addEventListener !== 'function')
      ) {
        return;
      }
      const attach = (type: string, listener: (event: unknown) => void): void => {
        if (nativeAdd !== undefined) ReflectApply(nativeAdd, pc, [type, listener]);
        else pc.addEventListener(type, listener);
      };
      const detach = (type: string, listener: (event: unknown) => void): void => {
        if (nativeRemove !== undefined) ReflectApply(nativeRemove, pc, [type, listener]);
        else pc.removeEventListener(type, listener);
      };
      const untrack = (): void => {
        this.#tracked.get(pc)?.off();
        this.#tracked.delete(pc);
      };
      const guard =
        (handler: (event: unknown) => void) =>
        (event: unknown): void => {
          try {
            if ((event as { isTrusted?: unknown } | null)?.isTrusted === false) return;
            handler(event);
          } catch {
            // observe-only
          }
        };
      const onConnection = guard(() => {
        const state = pc.connectionState;
        if (typeof state !== 'string' || !CONNECTION_STATES.has(state)) return;
        this.emit('state', { kind: 'peer', state });
        if (state === 'closed') untrack();
      });
      const onIce = guard(() => {
        const state = pc.iceConnectionState;
        if (typeof state !== 'string' || !ICE_STATES.has(state)) return;
        this.emit('state', { kind: 'ice', state });
        if (state === 'closed') untrack();
      });
      // Only `errorCode`, `errorText` and `url` are read: the event's `address` and `port` are the local IP.
      const onIceError = guard((event) => {
        const e = event as { errorCode?: unknown; errorText?: unknown; url?: unknown };
        const text = clip(
          typeof e.errorText === 'string'
            ? sanitizeErrorMessage(e.errorText.replace(IP_IN_TEXT, '<address>'))
            : undefined,
          MAX_TEXT,
        );
        const url = iceServerLabel(e.url);
        this.emit('iceerror', {
          ...(typeof e.errorCode === 'number' && NumberIsFinite(e.errorCode)
            ? { errorCode: e.errorCode }
            : {}),
          ...(text !== undefined ? { errorText: text } : {}),
          ...(url !== undefined ? { url } : {}),
        });
      });
      // Never throws: an application subclass may override `removeEventListener`, and a stuck entry would block every later connection.
      const off = (): void => {
        try {
          detach('connectionstatechange', onConnection);
          detach('iceconnectionstatechange', onIce);
          detach('icecandidateerror', onIceError);
        } catch {
          // hostile removeEventListener
        }
      };
      try {
        attach('connectionstatechange', onConnection);
        attach('iceconnectionstatechange', onIce);
        attach('icecandidateerror', onIceError);
      } catch (error) {
        off(); // a partial attach must not leave listeners behind
        throw error;
      }
      this.#tracked.set(pc, { previous: new Map(), off });
    } catch (error) {
      this.#report(error);
    }
  }

  async sample(): Promise<WebRtcSample | undefined> {
    this.#prune();
    const live = [...this.#tracked].filter(([pc]) => isConnected(pc)).slice(-MAX_SAMPLED);
    const parts = await Promise.all(
      live.map(async ([pc, tracked]) => {
        try {
          const read = pc.getStats;
          if (typeof read !== 'function') return undefined;
          return summarizeStats(
            await withTimeout(ReflectApply(read, pc, []), STATS_TIMEOUT_MS),
            tracked.previous,
          );
        } catch {
          return undefined; // a closed or hostile connection
        }
      }),
    );
    return worstOf(parts);
  }
}

export function createWebRtcSource(
  win: object,
  onError?: (error: unknown) => void,
): Interceptor<WebRtcEvents> & WebRtcSource {
  return new WebRtcSourceImpl(win, onError);
}

/**
 * The WebRTC source of one injected window, shared through the carrier. Undefined where the window has no
 * `RTCPeerConnection` (the feature self-skips) or reading it throws (reported, never raised).
 */
export function webRtcSourceFor(
  win: object | undefined,
  options: { carrier?: object; onError?: (error: unknown) => void } = {},
): (Interceptor<WebRtcEvents> & WebRtcSource) | undefined {
  if (win === undefined) return undefined;
  const present = hostRead(
    () => KEYS.some((key) => typeof (win as Record<string, unknown>)[key] === 'function'),
    options.onError,
  );
  if (present !== true) return undefined;
  return getOrCreateInterceptor(
    'browser-webrtc',
    () => createWebRtcSource(win, options.onError),
    options.carrier,
  ) as Interceptor<WebRtcEvents> & WebRtcSource;
}
